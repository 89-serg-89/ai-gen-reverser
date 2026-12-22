# 📋 План развития AI Genesis Reverser (кратко)

## ~~Этап 0: Перенос ядра из ai-start (~1 день)~~

### Цель: Переиспользовать готовую архитектуру агентов и инструментов

**Что делаем:**

- Создаём новый репозиторий `ai-gen-reverser`
- Копируем из `ai-start` (commit `d030599`): `src/core/*`, `workspace-tool.ts`, `git-tool.ts`, `command-tool.ts`, `command-policy.ts`
- Чистим `package.json`: убираем `playwright`, `serve`; добавляем `pngjs`, `midi-writer-js`
- Обновляем `Dockerfile`: добавляем `radare2` в системные зависимости
- Настраиваем `command-policy.ts` под белый список реверс-инжиниринга (`r2`, `git`, `cat`, `ls`)
- Создаём структуру папок: `workspace/roms/`, `workspace/extracted/`, `workspace/games-configs/`, `knowledge/`

**Результат: Контейнер стартует, ядро агентов работает, готовы к написанию специфичных инструментов**

## ~~Этап 1: Базовые инструменты для ROM (2 дня)~~

### Цель: Дать агентам "руки" для работы с бинарным файлом

**Что делаем:**

- `RomParserTool`: парсит заголовок Sega ROM по смещениям `0x100`–`0x1AC` (название, copyright, ROM/RAM адреса, чексумма)
- `DisassemblerTool`: обёртка над `radare2`, принимает путь к ROM + диапазон адресов, возвращает M68k ассемблер
- `AssetExtractorTool`: выгружает сырые байты из ROM по указанному диапазону адресов в `Buffer`
- Добавляем защиту: `CommandTool` разрешает `r2` только для файлов внутри `/app/workspace`
- Пишем unit-тесты на `dune.gen`

**Результат: Три рабочих инструмента, протестированных на реальном ROM**

## ~~Этап 2: RomInspectorAgent (1 день)~~

### Цель: Автоматический анализ структуры ROM и генерация отчёта

**Что делаем:**

- Системный промпт с базовой картой памяти Genesis (VDP, Z80, YM2612)
- Агент вызывает `RomParserTool`, валидирует чексумму
- Формирует структурированный Markdown-отчёт (название, размеры, точка входа, RAM диапазон)
- Сохраняет через `WorkspaceTool` в `workspace/extracted/<game>/header.md`
- Интегрируем команду `inspect <rom-path>` в `index.ts`
- Создаём `workspace/games-configs/dune.json` с базовой информацией

**Результат: `docker-compose run ai-reverser inspect ./workspace/roms/dune.gen` создаёт читаемый отчёт о ROM**

## ~~Этап 3: Первая победа — извлечение графики (3 дня)~~

### Цель: Получить реальный PNG заглавного экрана Dune

**Что делаем:**

- `PaletteExtractorTool`: парсит 4bpp палитру Genesis (BGR 4-bit → RGB 8-bit), сохраняет в JSON
- `TileDecoderTool`: декодирует planar 4bpp тайлы 8×8, рендерит в PNG через `pngjs`
- `AssetHunterAgent`: получает точку входа от Inspector, дизассемблирует первые 500 инструкций, ищет ссылки на VDP и адреса графики
- LLM анализирует паттерны и находит заглавный экран
- Пайплайн: `InspectorAgent` → `AssetHunterAgent` → `TileDecoderTool` → `title_screen.png` + `palette.json`
- Результаты сохраняются локально в `workspace/extracted/` и не коммитятся в git (лицензированные производные ассеты)

**Результат: В `workspace/extracted/dune/graphics/` лежит `title_screen.png` — реальная картинка заглавного экрана Dune**

## ~~Этап 4: Извлечение звуков (2–3 дня)~~

### Цель: Получить MIDI главной темы из ROM

**Что делаем:**

- `SoundDriverDetectorTool`: анализирует Z80 RAM (`0xA00000`–`0xA02000`), определяет драйвер (GEMS/SMPS/custom)
- `MidiConverterTool`: парсит нотные данные конкретного драйвера, генерирует стандартный MIDI
- Расширяем `AssetHunterAgent` промптом для поиска музыки
- Добавляем в `knowledge/` документацию по GEMS/SMPS форматам

**Результат: `workspace/extracted/dune/sounds/main_theme.mid` — открывается в любом MIDI-плеере**

## ~~Этап 5: Извлечение игровой логики (3–4 дня)~~

### Цель: Получить TypeScript-функции ключевых механик с комментариями

**Этап 5.1 (реализовано):**

- `src/core/m68k.ts`: парсер вывода `r2 pd` и детерминированный конвертер функции M68k → валидный TS-модуль (state machine `switch(pc)`, `M68kMemory`, регистры/флаги/хелперы, `TODO(unsupported)` для неизвестных инструкций)
- `LogicConverterTool` (`translate_m68k_function`): r2 `DisassemblerTool` (инжектируемый для тестов) → `{ savedPath, name, address, endAddress, instructionCount, typescript, warnings, signatures, suggestedName }`, запись только в `workspace/extracted/`
- CLI `analyze-function <rom> <address> [instructionCount] [outputPath]` → `extracted/<game>/logic/sub_<addr>.ts`
- `knowledge/m68k-to-ts.md`: соглашения, поддержанные инструкции, ограничения и шаблоны Genesis-логики; тесты `tests/m68k.test.ts`, `tests/logic-converter-tool.test.ts`

**Этап 5.2 (реализовано):**

- `src/core/logic.ts`: детерминированный анализ сигнатур функций (`controller-read`, `vblank-wait`, `main-loop`, `jump-table`, `math`, `struct-access`), авто-подсказки имён (`readJoystickInput`, `waitForVBlank`, `mainLoop`, `calculateCombat`, `updateUnitPosition`) и скан сырого ROM на ссылки к портам контроллеров/VDP (`scanRomForSignatureCandidates`)
- `LogicAnalyzerAgent`: план из `logic.functions` конфига (zod-валидация, запрет `sub_<addr>`), LLM-поиск с сигнатурами/инструментами r2 и feedback-повторами, либо детерминированный скан сигнатур; перевод M68k → TypeScript с комментариями `Description`/`Note: Detected signature ...`, осмысленное авто-именование, атомарная запись `extracted/<game>/logic/<snake_name>.ts` и ассеты `type: "logic"`
- `TeamLeadAgent`: итеративный пайплайн — один план и запуск `LogicAnalyzerAgent` для каждой ключевой функции; CLI `analyze-logic <rom> [function-name]`
- `knowledge/logic-patterns.md`: шаблоны чтения джойстика, главного цикла/VBlank, структур юнитов, боя, jump-таблиц, конфиг `logic.functions`, правила имён и ограничения; тесты `tests/logic-analysis.test.ts`, `tests/logic-analyzer-agent.test.ts`, CLI smoke

**Этап 5.3 (реализовано):**

- `FullReverseAgent` (`full-reverse`): единый пайплайн — инспекция ROM + графика (`AssetHunterAgent`) + звук (детекция Z80-драйвера + `SoundHunterAgent`) + логика (`TeamLeadAgent`); секции независимы, ошибки не прерывают остальные и попадают в отчёт, но делают `manifest.ok = false`
- `src/core/full-report.ts`: машиночитаемый `FullReverseManifest` (`schemaVersion`, `header: RomInfo`, секции `graphics`/`sound`/`logic` со статусами `ok`/`partial`/`failed`, `assets`, `warnings`) и детерминированный `renderFullReportMarkdown` → `extracted/<game>/manifest.json` + `extracted/<game>/report.md` (Summary, секции, ассеты, предупреждения)
- CLI `full-reverse <rom>`: печатает пути/метаданные секций, `Report:`/`Manifest:`, при успехе `Full reverse (ok): ...` и код 0; при ошибках секций отчёт всё равно записан, CLI печатает ошибки и завершается кодом 1
- Тесты: `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`, `tests/cli-full-reverse.test.ts`; документация — `AGENTS.md`, `README.md`

**Межфункциональный граф вызовов (реализовано, 6.6):**

- `src/core/call-graph.ts`: детерминированное извлечение прямых `JSR`/`BSR`-вызовов и `JMP`-хвостовых переходов, разрешение целей в имена функций по старту/диапазону, `unresolvedTargets` и циклы (SCC/самовызовы алгоритмом Тарьяна); `buildCallGraph`, `extractM68kCallSites`, `callGraphSummary`
- `LogicConverterTool`/`src/core/m68k.ts`: `callTargets` добавляет в TS именованные комментарии `// jsr -> <name> (0x...)` без изменения семантики вызова, результат возвращает `calls`
- `LogicAnalyzerAgent`/`TeamLeadAgent` передают имена целей из плана и возвращают `callGraph`; `FullReverseAgent` пишет его в `manifest.logic.callGraph`, `report.md` получает секцию `### Call graph`; CLI печатает сводку графа
- Тесты: `tests/call-graph.test.ts`, дополнения в `tests/logic-converter-tool.test.ts`, `tests/logic-analyzer-agent.test.ts`, `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`; документация — `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md`, `AGENTS.md`

**Результат: Набор TS-функций `readJoystickInput()`, `updateUnitPosition()`, `calculateCombat()` с комментариями**

## ~~Этап 6: Полировка (фоном)~~ (реализовано)

- ~~Structured outputs (json_schema) для надёжности ответов LLM~~ (реализовано: `src/core/structured-output.ts`, `ChatOptions.responseFormat` в `LLMProvider`, fallback без `response_format` для несовместимых провайдеров)
- ~~RAG на `knowledge/` — агент сам подтягивает документацию по VDP/звуку~~ (реализовано, 6.2: `src/core/knowledge.ts` — детерминированный BM25-подобный поиск по секциям Markdown, `KnowledgeSearchTool` (`search_knowledge`) в LLM-агентах, автоподстановка контекста в discovery-промпты, CLI `search-knowledge`)
- ~~`EmulatorStateTool` для валидации гипотез агента (запуск M68k эмулятора на N тактов)~~ (реализовано, 6.3: `src/core/m68k-emulator.ts` — детерминированный эмулятор подмножества 68000 (ROM + 64KB RAM + логирование I/O, сырые опкоды, регистры/флаги/trace/приближённые такты); `EmulatorStateTool` (`emulate_m68k`) + CLI `emulate <rom> [address] [maxSteps] [output-path]`; интеграция в LLM-discovery `LogicAnalyzerAgent`; документация `knowledge/emulator.md`)
- ~~Веб-интерфейс для просмотра извлечённых ассетов~~ (реализовано, 6.4: `src/web/server.ts` + `src/web/pages.ts` — локальный HTTP-просмотрщик `web [port] [host]` на `node:http`: список игр из `workspace/extracted`, каталог игры с `manifest.json`/`report.md`, превью PNG, палитр, JSON, Markdown, TS-логики и MIDI, безопасная раздача/экранирование; тесты `tests/web-viewer.test.ts`)
- ~~Поддержка дополнительных форматов сжатия (Nemesis, Enigma, Kosinski)~~ (реализовано, 6.5: `decodeKosinski`/`decodeNemesis`/`decodeEnigma` в `src/core/gfx.ts`, форматы `kosinski`/`nemesis`/`enigma` в `TileDecoderTool`, `TitleScreenConfig` и structured outputs; документация `knowledge/compression-algorithms.md`; тесты `tests/gfx-compression.test.ts`, интеграция в `tests/tile-decoder.test.ts`)
- ~~Межфункциональный граф вызовов и переименование `JSR`-целей~~ (реализовано, 6.6: `src/core/call-graph.ts` — узлы/рёбра/`unresolvedTargets`/`cycles`, `callTargets` в `LogicConverterTool` для именованных комментариев вызовов, `callGraph` в `LogicAnalyzerAgent`/`TeamLeadAgent`/`FullReverseAgent`, секция `### Call graph` в `report.md`, сводка в CLI; тесты `tests/call-graph.test.ts` + дополнения в существующих; документация `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md`)

## ~~Этап 6.1: Внеплановые правки~~ (реализовано)

По результатам проверки стороних инструментов, есть пара моментов:

- ~~P1-1 закрыт наполовину — главный остаточный риск.~~ **Закрыто:** добавлены независимые golden-векторы реальных ассетов Sonic 1 (`sonicretro/s1disasm`: Kosinski `artkos/Flowers at Ending.kos`, Nemesis XOR `artnem/Sega Logo (REV00).nem`, Enigma `tilemaps/Sega Logo (REV00).eni`) в `tests/helpers/compression-golden.ts`; ожидаемые длины и SHA-256 получены эталонными декодерами `Clownacy/accurate-kosinski`, `Clownacy/clownnemesis` и `flamewing/mdcomp` (commit'ы зафиксированы в фикстуре и `knowledge/compression-algorithms.md`), проверка — `tests/gfx-compression.test.ts` (включая ненулевое смещение в ROM). Байты реальных ассетов из репозитория удалены: в фикстуре остались только метаданные (длины/SHA-256), локальные файлы грузятся из `workspace/roms/sonic/golden/` (или `SONIC_GOLDEN_PATH`), без них golden-тесты скипаются, а в CI гоняется синтетика. Точечные тесты 16-го бита дескриптора Kosinski, round-trip через тестовые энкодеры, отклонение длины кода 0 и переполнения Nemesis сохранены.
- ~~Нет CI вообще — в корне нет .github/workflows.~~ **Закрыто:** добавлен `.github/workflows/ci.yml` — matrix Ubuntu + Windows, Node.js 22, `npm ci` → `npm run typecheck` → `npm test` → `npm run build` (с `CI=true`).
- ~~P2-4 частично: response_format по-прежнему уходит в каждую итерацию tool-calling.~~ **Закрыто:** `BaseAgent` больше не комбинирует `responseFormat` с непустым `tools`: при настроенных tools схема запрашивается только отдельным финальным вызовом без инструментов, если ответ модели ещё не JSON-объект (агент без tools передаёт схему сразу). Тест `tests/agent.test.ts` имитирует провайдера, который молча игнорирует tools при `json_schema`, и проверяет инвариант; fallback `OpenAIProvider` по ошибкам провайдера сохранён.
- ~~Покрытие «универсальности» — фактически только Dune.~~ **Закрыто:** `tests/universal-formats.test.ts` прогоняет не-Dune игру через `AssetHunterAgent` без LLM/r2 на синтетическом ROM с реальными ассетами Sonic 1 — Nemesis XOR тайлы + Enigma-план и Kosinski тайлы + Enigma-план (конфиг только с адресами/форматами, без Dune-специфики), а также offset-плоскость с `tileBase` и прозрачной рамкой.
- **Аудит Sonic 1 + 6.1 (review-opencode-20261221-1225):** закрыты P1-1…P1-3, P2-1…P2-6 — `decodeKosinskiWithInfo` получил `maxInputBytes`; `SoundDriverDetectorTool`/`detectSoundDriver` развели `size` (Z80-образ) и `romSize` (ROM-поток), добавили `compression: "kosinski"`, `decompressedSize`, `sizeSource`, ограничили эвристическую Kosinski-пробу входным окном и кэшем, минимальный пролог без IM1/JP допускается только для сжатых образов с доп. признаками, метаданные сжатия протянуты в `driver.json`/CLI/`report.md`; `tileBase` получил явную семантику (пустые/внеплоскостные ячейки прозрачны, индекс ниже базы — ошибка), `BaseAgent` использует общий `extractJsonObject`-парсинг и сохраняет исходный ответ при сбое финального schema-вызова; обновлены `knowledge/`, промпт `AssetHunterAgent`, `AGENTS.md`, `README.md`; добавлены тесты (`tests/games-configs.test.ts`, `tileBase`, Kosinski `consumedBytes`/metadata, негативные Z80-тесты, structured output).

## ~~Этап 7: Браузерный ремейк~~ (реализовано)

### Анализ: что уже есть после Этапа 6

| Область              | Есть                                                                                                                                                                                            | Не хватает для ремейка                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ROM и инфраструктура | Парсинг заголовка, `inspect`, конфиги игр, `manifest.json`/`report.md`, RAG по `knowledge/`, structured outputs, Docker, unit-тесты                                                             | Схемы данных под рантайм ремейка (сцены, спрайты, уровни, SFX, сущности), версионируемый формат «пака ремейка», экспорт статической сборки                                                                                                                                                                                                  |
| Графика              | CRAM-палитры, 4bpp-тайлы 8×8, статический `renderViewport`, декодеры Dune LZSS, Kosinski, Nemesis, Enigma, извлечение `titleScreen` Dune в PNG                                                  | Спрайты и VDP SAT (палитровые линии, flips, приоритеты), анимации/кадры, тайлмапы уровней и метатайлы, прокрутка/параллакс, коллизии, HUD/шрифты, палитровые циклы, VDP-регистры/DMA, сборка атласов, рантайм-рендер сцены и камеры                                                                                                         |
| Звук                 | Детекция Z80-драйвера (GEMS/SMPS/custom), парсинг GEMS-подобных банков Dune → MIDI (темп, инструменты как program change, циклы)                                                                | YM2612 FM-патчи (операторы, огибающие, LFO) и PSG, SFX/PCM, 60Hz effect-clock треки, исполняемый звуковой бэкенд в браузере (WebAudio/YM2612+PSG синтез или детерминированный рендер в аудиофайлы), менеджер музыки/SFX, VGM/регистровый лог; MIDI не передаёт тембр                                                                        |
| Логика               | Дизассемблирование r2, детерминированный перевод окна M68k → TS state machine (`M68kMemory`), сигнатуры функций, прямой граф вызовов, эмулятор подмножества 68000 с логированием I/O, `emulate` | Исполняемые модули с реальными межфункциональными вызовами и таблицами переходов (включая косвенные/jump-table), семантика memory-mapped I/O (VDP/контроллер/Z80/прерывания), модель RAM/объектов/таблиц данных, восстановление состояний игры (меню, уровни, сущности, ИИ, физика, бой, скрипты), дифференциальная проверка против эталона |
| Веб                  | Локальный статический просмотрщик ассетов (`web`) без клиентского JS, безопасная раздача                                                                                                        | Сам браузерный рантайм: Canvas/WebGL-рендерер, загрузчик пака, игровой цикл, ввод (клавиатура/геймпад), аудио, адаптер игры, статическая сборка, браузерные тесты                                                                                                                                                                           |
| Конфиги и покрытие   | `GameConfig`: `titleScreen`, `sounds`, `logic.functions`; для Dune — заглавный экран, главная тема, 3 функции логики                                                                            | Секции конфига для спрайтов/анимаций, уровней/сцен, SFX/патчей, таблиц данных и правил игры; покрытие не только заглавного экрана, но и игрового вертикального среза                                                                                                                                                                        |

**Вывод:** пайплайн Этапа 6 — это «экстрактор знаний и ассетов», а не готовый движок ремейка. Графика ограничена статичным заглавным экраном, звук — MIDI-нотацией без тембра, логика — самодостаточными TS-модулями без исполняемой семантики Genesis и без данных уровней/сущностей, а веб-часть — только просмотрщиком. Для полноценного ремейка нужны: (1) единый контракт данных между экстракторами и браузером, (2) извлечение спрайтов, уровней и полноценного звука, (3) исполняемая модель логики и данных игры, (4) сам браузерный рантайм и (5) воспроизводимая проверка поведения.

### Цель и границы Этапа 7

**Цель:** по одному ROM и конфигу игры получать статический браузерный ремейк, который запускается без сервера, Node.js и ROM в рантайме, использует извлечённые ассеты и восстановленную логику (не WASM-эмулятор ROM) и проходит воспроизводимый вертикальный срез: заглавный экран → выбор/старт миссии → игровой процесс → победа/поражение.

**Не входит:** эмуляция оригинального ROM в браузере, побитовая точность железа Genesis, универсальная поддержка всех игр сразу (сначала один целевой вертикальный срез на Dune, архитектура — конфигурируемая под другие игры), экспорт в Godot/Unity и другие консоли (переносятся в «Горизонт» после 7.8).

### Архитектурный принцип

- **Extract once → Remake Pack → Runtime.** Node/Docker/LLM-инструменты пишут версионируемый `workspace/extracted/<game>/remake/pack.json` (данные + ссылки на ассеты), браузерный рантайм читает только пак и не знает про ROM, r2 и LLM.
- **Два контура:** `src/remake/` — браузерный рантайм без Node-зависимостей (TypeScript + HTML5 Canvas 2D/WebGL, сборка статики); `src/tools`/`src/agents`/`src/core` — расширение экстракторов и схем, которые готовят пак.
- **Один источник схем:** zod-схемы пака и секций конфига в `src/types`/`src/core`, из них же типы рантайма; невалидный/частичный пак деградирует с понятной ошибкой, как `manifest.json` в веб-просмотрщике.
- **Детерминизм и проверяемость:** рантайм по фиксированным входным событиям даёт одинаковое состояние; фикстуры для тестов — синтетический ROM, реальный ROM — опционально через `skipIf`.

### Поэтапный маршрут

#### ~~Этап 7.1: Контракт данных ремейка и каркас браузерного рантайма~~ (реализовано)

**Что делаем:**

- `src/core/remake-pack.ts`: zod-схема `RemakePack` (`schemaVersion`, `game`, `palettes`, `tilesets`, `sprites`, `scenes`/`levels`, `audio`, `logic`, `assets`, `warnings`) + типы; расширение `GameConfig` новыми секциями (или отдельный `remake`-блок с обратной совместимостью).
- `src/remake/` — каркас рантайма: загрузчик пака, игровой цикл с фиксированным шагом, Canvas 320×224 с целочисленным масштабированием, рендер статического заглавного экрана из существующих `palette.json`/тайлов, ввод клавиатуры/геймпада, статическая сборка (`npm run build:web`, без Node в браузере).
- Команда `remake [game]`/экспорт пака из уже извлечённых `graphics`/`sounds`/`logic` (пока без новых экстракторов) и тесты схемы/загрузчика.

**Результат:** статическая страница открывается в браузере и показывает заглавный экран Dune из пака ремейка; `npm test` + `typecheck` + `build` зелёные.

**Реализовано (7.1):**

- `src/core/remake-pack.ts`: zod-схема `RemakePack` (`schemaVersion: 1`, `game`, `title?`, `viewport`, `palettes`, `tilesets`, `sprites`, `scenes`, `levels`, `audio`, `logic`, `assets`, `warnings`) с проверкой перекрёстных ссылок (asset/palette/track/scene), безопасных относительных путей и уникальности id; типы выводятся из схемы, `GameConfig` получил обратно совместимый блок `remake` (`title`, `titleMusic`, `viewport`)
- `src/core/remake-export.ts` + CLI `remake [game]`: экспорт `workspace/extracted/<game>/remake/pack.json` и копий ассетов (`assets/graphics`, `assets/sounds`, `assets/logic`) из уже извлечённых `manifest.json`/PNG/палитры/MIDI/TS-логики без ROM, r2 и LLM; пути из манифеста проверяются на выход за `extracted/<game>` и symlink-escape, отсутствующие/небезопасные ассеты дают `warnings` и деградацию; `romPath`/ROM-байты в пак не попадают
- `src/remake/`: браузерный рантайм без Node-зависимостей — загрузчик/валидация пака и хранилище ассетов (`pack-loader.ts`), фиксированный шаг 1/60 с ограничением кадра (`game-loop.ts`), ввод клавиатуры/геймпада (`input.ts`), Canvas 2D-рендер статической сцены с целочисленным масштабированием (`renderer.ts`), точка входа `main.ts` + `index.html`
- `scripts/build-web.mjs` + `npm run build:web`: Vite-сборка IIFE-бандла `dist/web/runtime.js` и `dist/web/index.html` со встроенными паком и ассетами (data URL), пригодная для открытия без сервера/Node/ROM
- Тесты: `tests/remake-pack.test.ts` (схема, перекрёстные ссылки, загрузчик, фиксированный шаг, ввод, рендер, экспортёр) и CLI smoke `remake` в `tests/cli-inspect.test.ts`; документация — `AGENTS.md`, `README.md`, `knowledge/browser-remake.md`

#### ~~Этап 7.2: Спрайты, анимации и атласы~~ (реализовано)

**Что делаем:**

- Декодирование спрайтов Genesis: VDP SAT-записи, 4bpp-тайлы спрайтов, палитровые линии, flips, приоритет; `SpriteExtractorTool` + конфиг `graphics.sprites`/`scenes` (адреса тайлов, SAT/списка спрайтов, палитр).
- Формат атласов: PNG-атлас + JSON (кадры, origin, размер, hitbox, длительности анимаций, палитровая линия), сборка спрайт-листов и анимаций; поддержка Dune-форматов и существующих декодеров сжатия.
- Рантайм: спрайтовый рендерер, проигрывание анимаций, сортировка по слоям/приоритету, тестовые сцены; расширение `knowledge/` (`vdp-registers.md` — спрайты/SAT) и юнит-тесты на синтетической фикстуре.

**Результат:** спрайты и анимации извлекаются в атлас, рантайм рисует анимированные объекты поверх фона с корректными палитрами и флипами.

**Реализовано (7.2):**

- `src/core/sprites.ts`: парсер SAT (`parseSatEntry`/`parseSatTable`: Y/link, size/tile, priority/palette/vflip/hflip, X, координаты −128, обход link-цепочки/циклы), `definitions`-записи, column-major композиция 4bpp тайлов с прозрачным цветом 0, палитровыми линиями и flips, чтение CRAM-сегментов, декодирование тайлов всеми форматами (`dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`), сборка PNG-атласа + JSON (`spriteAtlasSchema`: frames/origin/hitbox/paletteLine/priority/animations) полочной упаковкой
- `SpriteExtractorTool` (`extract_sprites`) + CLI `extract-sprites <rom> [sprite]`: валидация `graphics.sprites` zod-схемой, запись `extracted/<game>/graphics/sprites/<name>.{png,json}` через path-guard
- Пак ремейка: `sprites[] = { id, asset, metadata, width, height, animations[], paletteId? }`, `scenes[].sprites[] = { spriteId, animation?, x, y, layer: "back"|"front", zIndex, hflip, vflip, playing }`; `remake` копирует атласы (`assets/sprites/`) и размещения из `remake.sceneSprites` с warnings на отсутствующие/невалидные ссылки
- Рантайм: `src/remake/sprite-runtime.ts` — детерминированное проигрывание анимаций (loop по модулю, non-loop держит последний кадр), `drawSceneWithSprites` (фон → слой back → фоновая картинка → слой front, сортировка layer/zIndex, frame-подпрямоугольник, origin, hflip/vflip через Canvas-трансформации), `computeSpriteHitboxScreenRect`; `renderer.ts` расширен `drawSceneBackground`/трансформациями; `main.ts` загружает JSON/PNG атласов из data URL и продвигает анимации на фиксированном шаге
- Документация: `knowledge/vdp-registers.md` (SAT/спрайты, атлас, конфиг, кратко тайлмапы/скролл/DMA), обновлены `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/sprites.test.ts` (SAT/композиция/атлас/схема/инструмент/рантайм/экспорт), CLI smoke `extract-sprites` и валидация `graphics.sprites` в `tests/games-configs.test.ts`

#### ~~Этап 7.3: Уровни, тайлмапы, прокрутка и коллизии~~ (реализовано)

**Что делаем:**

- `LevelExtractorTool` + конфиг `levels`/`scenes`: plane-тайлмапы (включая Dune chunk-list), метатайлы/чанки, размеры, слои, parallax/scroll-параметры, палитровые циклы, HUD/шрифты (тайлы + таблица), карты коллизий.
- Рантайм: загрузка сцены/уровня, камера, многослойный скролл (background/foreground), проигрывание палитровых циклов, отрисовка HUD, API запросов коллизий для логики; фикстура + golden-проверка рендера.
- Документация `knowledge/vdp-registers.md` (тайлмапы, скролл, окно, DMA).

**Результат:** извлечённый уровень Dune (или синтетической фикстуры) рендерится в рантайме со скроллом/слоями и картой коллизий; PNG-эталон совпадает с ожидаемым.

**Реализовано (7.3):**

- `src/core/levels.ts`: декодирование plane-тайлмапов всеми форматами (`none`, `dune-lzss`, `dune-lzss-list`/`decodeDunePlaneStream`, `kosinski`, `nemesis`, `enigma`), разворачивание метатайлов (`layer.metatiles`), сборка level-ассета (`levelSchema` в `src/core/remake-pack.ts`: тайлы в base64 4bpp, `paletteLines`, слои `background`/`foreground`/`hud` с `scroll {factorX, factorY, autoX, autoY, wrapX, wrapY}`, `tileBase`/`transparentColor0`/`skipZeroCells`, карта коллизий `solid[]`, палитровые циклы, `spawn`) и превью-кадра
- HUD/шрифты: `hud.font` (`firstChar`/`tileOffset` или явная `table`, `advanceTiles`, `lineHeightTiles`) + `hud.texts` компилируются в экранный слой `role: "hud"` (не зависит от камеры)
- `LevelExtractorTool` (`extract_levels`) + CLI `extract-levels <rom> [level]` (+ шаг в `extract-all`): запись `extracted/<game>/levels/<name>.{json,png}` через path-guard; валидация `levels` zod-схемой
- Рантайм: `src/remake/level-renderer.ts` — детерминированный программный рендерер RGBA (слои background→foreground→hud, камера, параллакс, автопрокрутка, wrap, палитровые циклы `applyPaletteCycles`, flips/палитровые линии/прозрачный 0); `src/remake/level-runtime.ts` — `createLevelRuntime`, `advanceLevelRuntime` (ввод/камера/время, clamp к границам), `setLevelCamera`, `renderLevelRuntime`, API коллизий (`isSolidLevelTile`/`isSolidLevelPixel`/`levelRectCollides`/`moveLevelRect` с раздельным разрешением по осям); `main.ts` грузит JSON уровней из пака и рендерит level-сцены (камера стрелками/WASD, спрайты поверх)
- Пак/экспорт: `scenes[].levelId` (background теперь опционален при levelId), `levels[] = { id, sceneId?, title, width, height, asset }`, `remake` копирует `assets/levels/<name>.json` (+PNG-превью), добавляет палитру `level_<name>` и сцену `kind: "level"` из `levels.<name>` (`sceneId`, `title`, `music`)
- Документация: `knowledge/vdp-registers.md` (тайлмапы/скролл/уровень/коллизии/HUD), `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/levels.test.ts` (синтетическая фикстура: plane/`dune-lzss-list`/метатайлы, HUD, циклы, коллизии, golden SHA-256 кадра, рантайм, экспорт), CLI smoke `extract-levels` в `tests/cli-inspect.test.ts`, валидация `levels` в `tests/games-configs.test.ts`

#### ~~Этап 7.4: Звук ремейка — FM/PSG, SFX и браузерное воспроизведение~~ (реализовано)

**Что делаем:**

- Извлечение YM2612-патчей (операторы, множители, огибающие, feedback/algorithm, LFO), последовательностей каналов, PSG-треков, SFX/PCM и 60Hz effect-clock треков (`0x6d`) — расширение `src/core/midi.ts`/`src/core/sound.ts`, новые секции конфига `sounds.sfx`/`sounds.patches`, `extract-audio`/расширение `SoundHunterAgent`.
- Единый `SoundBank` JSON (музыка, SFX, патчи, события) и два режима воспроизведения: детерминированный рендер в аудиофайлы (WAV/OGG) для ассетов и/или лёгкий TS-синтезатор YM2612+PSG в WebAudio/AudioWorklet; MIDI-экспорт сохраняется.
- Рантайм-менеджер аудио: музыка с циклами и сменой треков, SFX по событиям, громкость/пауза; тесты парсинга и детерминированного рендера (эталонные чанки/хэши).

**Результат:** главная тема (с корректным intro+loop) и хотя бы один SFX слышимо звучат в браузере без MIDI-плеера и внешних ассетов; FM/PSG-синтез — детерминированная приближённая модель YM2612/SN76489 (алгоритмы, feedback, TL, дБ-огибающие, pan/LFO, PSG-аттенюатор/огибающие), а не побитовая эмуляция и не гарантия идентичного оригиналу тембра.

**Реализовано (7.4):**

- `src/core/midi.ts`: `parseGemsSongDetailed` (velocity из CVOL на момент ноты + global volume; pan `0x6A`, SFX-триггеры `0x62`, управляющие события `0x66/0x67/0x69/0x6B/0x6C/0x6E/0x72 selector 0..3`, loop-регион `0x64 0x7F..0x65`, frame-clock `0x6D` треки, `gemsTickToSeconds` по карте темпов) без изменения существующего MIDI-экспорта
- `src/core/sound-bank.ts`: браузерно-безопасная zod-схема `SoundBank` (`schemaVersion: 2`, `patchSets[]`: FM-патчи YM2612 (`lfo`, `feedbackAlgorithm`, `panFms`, 4 оператора `dtMul/tl/ksAr/amD1r/d2r/d1lRr`), PSG tone/noise, DAC-патчи, структурированные `psgInstruments` (offset + шаги `durationTicks`/`delta`), 8-bit PCM-сэмплы с `flags/rate/loop`, `warnings[]`; `songs[]`: музыка/SFX, frame-clock, `loopStartSeconds`/`loopEndSeconds`, tempoEvents, tracks, notes с секундами/pan/instrument, `sfxTriggers[]`, `events[]`, `warnings[]`) + `parseSoundBank`/`validateSoundBank`
- `src/core/audio-extract.ts`: разбор GEMS patch table с записями переменной длины по типу/offset'ам (0x27/7/2/1 байт, unknown type `0x63` → warning и пропуск), PSG-таблицы переменной длины по offset'ам и терминатору `0x00`, DAC-таблицы (12-байтные записи + PCM + flags/rate), сборка единого SoundBank из `sounds.patches`/`sounds.music`/`sounds.sfx`, обрезка повторов по loop-региону, ранний STOP без хвоста тишины, warnings об отсутствующих DAC-сэмплах/special mode; `renderSoundBankSongToWav`
- `src/core/audio-synth.ts`: детерминированный компактный синтезатор YM2612 (4-op FM, 8 алгоритмов с исправленным alg 6, feedback, DT/MUL, TL 0.75 дБ/ед., дБ-огибающие с таблицей EG-скоростей, D1R=0/D2R=0 удерживают уровень, D1L до −93 дБ, KS, LFO/AMS/FMS, стерео `panFms`) + SN76489 PSG (tone/noise, 4-битный аттенюатор 2 дБ/шаг, 15-битный LFSR, огибающая и pitch-последовательности `psgInstruments`) + DAC-сэмплы (`rate`/`loop`); инкрементальный `SongSynthesizer` (`render` — сырой микс, `resetToLoop`, микрофейд на границе), `renderSongToPcm` (один мягкий лимитер), `encodeWavPcm16` (браузерно-безопасен)
- Конфиг: `sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? }`, `sounds.sfx.<key> { bankAddress, songId, durationTicks?, patches?, loop? }`, `sounds.music.<key>.patches?`; для Dune добавлены наборы `title`/`mission` и SFX `titleCue`/`missionSelect`
- CLI `extract-audio <rom> [track-or-sfx]` (и `npm run extract-audio`): SoundBank JSON → `extracted/<game>/sounds/sound_bank.json`, WAV-рендер треков (44100 Hz) → `sounds/rendered/<key>.wav`; `SoundHunterAgent` пишет SoundBank JSON и возвращает `soundBankPath`/`sfx`/`patchSets`
- Ремейк-пак/рантайм: `audio.soundBank?` + `audio.sfx[]`/`audio.patches[]` со ссылкой на SoundBank-ассет, `remake` копирует `sound_bank.json` в `assets/sounds/`; `src/remake/audio-runtime.ts` — `AudioEngine` (музыка с циклом в loop-регион/сменой/паузой, SFX по событиям, громкость, один лимитер на выходе) + браузерный адаптер `attachBrowserAudioOutput` (WebAudio AudioWorklet с fallback на AudioBuffer); `main.ts` играет музыку сцены, SFX клавишами 1..N, пауза P
- Документация: `knowledge/sound-drivers.md` (формат патчей/DAC/SFX и SoundBank), `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/audio.test.ts` (патчи/таблицы переменной длины/unknown type/SoundBank v2/per-note velocity/loop/ранний STOP/события/огибающие/panFms/LFO/alg 6/PSG/DAC/детерминизм рендера/WAV/AudioEngine/экспорт + metadata-only golden Dune при наличии локального ROM), CLI smoke `extract-audio` в `tests/cli-sound.test.ts`, общий tsc-билд `tests/global-setup.ts`

#### ~~Этап 7.5: Логика как исполняемая модель и данные игры~~ (реализовано)

**Что делаем:**

- Исполняемая модель вместо самодостаточных state machine: рантайм-память `RemakeMemory` (RAM/ROM-регионы, контроллер, звук, кадровый тик/VBlank), реальные межфункциональные вызовы по графу, разрешение косвенных `JSR`/`JMP` и jump-таблиц, таблиц данных; конвертер/интерпретатор 68000-подмножества с абстракцией I/O-бэкенда (render/input/sound) вместо заглушек.
- Расширение эмулятора для валидации: пошаговый/покадровый режим, инъекция ввода, снимки RAM, трассировка памяти и точек входа; инструменты/агент поиска данных игры (`GameplayAnalyzerAgent`/`DataTableTool`): таблицы объектов, параметры сущностей, скрипты, ИИ, уровни, правила боя, константы.
- Секции конфига `gameplay`/`logic.data`: описание сущностей, статов, таблиц, начального состояния уровня; zod-валидация; отчёт о непокрытых инструкциях/неразрешённых целях.

**Результат:** ключевые механики (ввод → движение → коллизии/бой → HUD) исполняются в TS-рантайме, а трассы состояния/RAM совпадают с эталонным прогоном эмулятора на скриптованных входах в заданном допуске; в ключевых путях нет `TODO(unsupported)`.

**Реализовано (7.5):**

- `src/core/m68k-emulator.ts` сделан браузерно-безопасным (`Uint8Array` вместо Buffer, экспортируемые `M68kMemoryBus`/`M68kState`), добавлен покадровый режим (`maxFrames`/`cyclesPerFrame`, stop reason `frame-limit`), инъекция ввода контроллеров по кадрам (`inputFrames`, `frameCounter` в RAM), снимки 64KB RAM (`snapshots` с `ramBase64`), трассировка точек входа (`entryPoints` → `entryHits`) и чтений/записей памяти CPU (`memoryTrace` с фильтром адресов/лимитом); `EmulatorStateTool`/`emulate_m68k` принимает новые аргументы и отдаёт их в JSON
- `src/core/remake-logic.ts` (браузерно-безопасно): `RemakeMemory` (64KB work RAM `0xFF0000–0xFFFFFF`, регионы кода/данных, контроллеры `0xA10003/05/07`, I/O-бэкенд input/VDP/sound, `tickFrame()` с VBlank-счётчиком и `onFrame`), `RemakeLogicRuntime` — загружает окна кода функций из `logic/program.json` и исполняет их тем же `M68kState` (реальные JSR/RTS между функциями, косвенные `JMP (An)` и jump-таблицы через регионы данных, сентинел возврата, `registers`/`trace`/остановы, снимки RAM); `LogicConverterTool` возвращает `codeHex` (образ окна инструкций из `buildM68kCodeImage` в `src/core/m68k.ts`), `LogicAnalyzerAgent` пишет `extracted/<game>/logic/program.json` (`functions[].codeHex`, `unresolvedTargets`, `warnings` без `TODO(unsupported)`-отчёта в ключевых путях)
- `src/core/gameplay.ts` + `src/types/index.ts`: zod-схемы `gameplay` (`entities`/`initialState`/`rules`) и `logic.data` (`tables`/`constants`/`entryPoints`), `extractDataTable` (u8/i8/u16/i16/u32/i32, проверка границ ROM), `buildGameplayAsset`/`gameplayAssetSchema` (нормализованные сущности/размещения/таблицы/константы/точки входа + warnings о неизвестных типах); `DataTableTool` (`extract_data_table`, CLI `extract-data-table`) пишет `extracted/<game>/logic/data_tables.json`; `GameplayAnalyzerAgent` (CLI `analyze-gameplay`, шаг `extract-all`) пишет `extracted/<game>/gameplay/gameplay.json`
- Remake Pack (`src/core/remake-pack.ts`): `logic.program`/`logic.gameplay` (ссылки на ассеты) + zod-схема `remakeLogicProgramSchema`/`parseLogicProgram` (проверка ключей, диапазонов, длины `codeHex`); `remake-export.ts` копирует `assets/logic/program.json` и `assets/gameplay/gameplay.json`, битые файлы → `warnings` и деградация, предупреждения программы/неразрешённые цели попадают в `warnings` пака; `src/remake/main.ts` загружает оба ассета и создаёт `RemakeLogicRuntime` (статус показывает число функций/сущностей/таблиц)
- Документация: `knowledge/browser-remake.md` (раздел 7.5: формат программы/данных, исполняемая модель, сверка с эмулятором, ограничения), `AGENTS.md`, `README.md`; тесты `tests/gameplay-logic.test.ts` (схемы/таблицы/инструмент/агент, `RemakeMemory`/I/O, исполнение JSR/косвенного JMP/jump-таблицы, равенство состояния с M68k-эмулятором, покадровый режим/снимки/entryHits/memoryTrace, экспорт в пак), CLI smoke `analyze-gameplay`/`extract-data-table`

#### ~~Этап 7.6: Игровой цикл и вертикальный срез (5–7 дней)~~

**Что делаем:**

- Рантайм-игровой слой: состояния (boot/заглавный экран/меню/уровень/пауза/game over/победа), система сущностей, физика/коллизии, камера, маппинг ввода, HUD, правила игры, переходы сцен, рестарт.
- Адаптер целевой игры (`src/games/<id>/`): связывает извлечённые данные/логику с рендерером и аудио; вертикальный срез на Dune — заглавный экран → старт миссии → игровой процесс → условие победы/поражения.
- Скриптованные сценарии/демо-режим для проверки, базовая производительность 60 FPS на Canvas.

**Результат:** играбельный вертикальный срез в браузере: управление с клавиатуры/геймпада, спрайты/уровень/звук/логика работают вместе, без Node/ROM/сети в рантайме.

**Реализовано (7.6):**

- `src/remake/game-runtime.ts` (браузерно-безопасно): `GameRuntime` — детерминированный конечный автомат `boot → title → menu → level ⇄ pause → gameOver/victory` с рестартом/возвратом, система сущностей из `gameplay.entities`/`initialState` (фракции, hp/статы, скорость, дальность, кулдауны), движение игрока с нормализацией диагонали/границами арены, преследование/контактный и дальний бой врагов, снаряды, сбор предметов, коллизии с уровнем (`moveLevelRect`/`isSolidLevelPixel`), камера с clamp, правила `defeatEnemies`/`collectAll`/`reachGoal`/`surviveMs` и поражение `playerDead`/`timeout`, HUD/подсказки, события `music`/`sfx`/`phase`/`victory`/`defeat`/`shot`/`entityDefeated`; `runGameReplay`/`replayInputAt`/`replayLength` — детерминированные скриптованные реплеи; `snapshot()` для регрессий.
- `src/core/gameplay.ts`: `GameplayAsset.rules` (строковые `player`/`damageFormula`/`victoryCondition`/`defeatCondition` из `gameplay.rules`, обратная совместимость — отсутствующее поле даёт `{}`); `GameConfig` Dune дополнен боевыми сущностями `missile` (игрок) и `raider` (враг), миссией из 3 размещений, `missionMs` и правилами победы/поражения.
- Адаптеры `src/games/`: `generic.ts` (`createGenericSlice`, вывод правил из `gameplay.rules`/констант/переменных, подключение level-сцены/фона, музыки сцен), `dune/index.ts` (`createDuneSlice`: fallback-сущности/позиции, анимации по атласам, звуковые id `missionSelect`/`titleCue`, Dune-подписи), `dune/demo.ts` (`DUNE_DEMO_SCRIPT`), `index.ts` (реестр адаптеров и демо-скриптов).
- Рантайм/браузер: `src/remake/entity-renderer.ts` (отрисовка динамических сущностей из атласов с камерой/origin/flips/zIndex, снаряды), `overlay.ts` (HUD-панель/подсказки), `logic-bridge.ts` (`GameLogicBridge`: передача маски ввода в entry point `input` из `gameplay.entryPoints` и `RemakeLogicRuntime`), `main.ts` переписан на `GameRuntime` + адаптер: фазы/сцены/уровень/сущности/HUD/события аудио (музыка/пауза/SFX), статус с фазой/HP/врагами/логикой; `?demo=1` проигрывает скриптованный демо-реплей; `sprite-runtime.ts` экспортирует `drawAtlasFrame`/`resolveSpriteAnimationFrameAtTime`.
- Тесты: `tests/game-slice.test.ts` (автомат фаз/пауза/рестарт, поражение/таймаут/дальний бой, коллизии/камера, детерминизм и реплеи, Dune-срез и демо до победы, fallback/поражение, generic-правила/level-сцена, рендер сущностей/HUD, мост логики, валидность конфига Dune); документация — `knowledge/browser-remake.md` (раздел 7.6), `AGENTS.md`, `README.md`.

#### ~~Этап 7.7: Дифференциальная валидация и регрессии (3–5 дней)~~ (реализовано)

**Что делаем:**

- Headless-прогон браузерного рантайма (Playwright или аналог) по детерминированным входным реплеям; сравнение с эталоном из M68k-эмулятора/записанных трасс состояния, скриншотов и аудио-событий.
- Тесты: синтетическая фикстура в CI, реальный ROM — опционально (`skipIf`); визуальные/поведенческие регрессии, проверка отсутствия сетевых запросов и ROM в паке, бюджеты размера/времени загрузки.

**Результат:** скриптованный реплей стабильно проходит в CI; изменения экстракторов или рантайма ловятся регрессионными тестами.

**Реализовано (7.7):**

- `src/core/remake-validation.ts` (браузерно-безопасно): запись детерминированной покадровой трассы реплея `recordGameReplay` (`GameReplayTrace`: `frames[{step, events, snapshot}]`, `events`, `eventSummary`, `finalSnapshot`, FNV-1a `hash`), `computeReplayTraceHash`, `compareReplayTraces` (рекурсивный diff с лимитом, `hashEqual`), `formatGameEvent`/`summarizeGameEvents`, `findExternalUrlReferences`; аудит пака `auditRemakePack(pack, assets, { budgets? })` — отсутствующие/лишние ассеты, ROM-сигнатуры (`SEGA GENESIS`/`MEGA DRIVE`/…), ROM-расширения и `romPath`/`romFile`, внешние URL в JSON/текстовых ассетах, бюджеты `DEFAULT_REMAKE_SIZE_BUDGETS` (`pack.json` 1 МБ, суммарно 8 МБ, ассет 4 МБ), статистика размеров.
- `src/remake/main.ts`: read-only отладочный мост `window.__remakeDebug` (`getSnapshot`/`getPhase`/`getEvents`/`getStatus`/`getError`/`getFixedSteps`/`getLogicState`/`getAudioState`) для headless-валидации; копит применённые игровые события (`recordedEvents`).
- `tests/helpers/remake-fixture.ts` + `remake-golden.ts`: синтетический Dune-подобный Remake Pack без реальных ROM/ассетов (PNG заглавного экрана/атласа, уровень 40×28 с коллизиями, gameplays с `missile`/`raider`, программа `readInput`, SoundBank, MIDI-заглушка) + golden-метаданные только с хэшами/длинами/сводкой событий.
- `tests/helpers/headless-remake.ts`: аналог Playwright без браузера — Vite собирает реальный IIFE-бандл `src/remake/main.ts` в память с виртуальным паком, исполняет в `node:vm` с детерминированными DOM/Canvas2D/Image/RAF/fetch-моками (PNG через `pngjs`, программная растеризация `fillRect`/`drawImage`/`putImageData` с трансформациями/flips/alpha, хэш пикселей кадра, опциональный PNG); фиксирует `requests.images`/`requests.fetches`, `warnings`, `pendingFrames`, пошаговый `runUntilTerminal` (снимки, события, скриншоты на сменах фаз).
- `tests/remake-validation.test.ts`: (1) детерминизм/сравнение трасс и hash; (2) аудит пака — ROM-сигнатуры, URL, ROM-поля, пропуски, лишние ассеты, бюджеты; (3) headless-прогон синтетического Dune-среза `?demo=1` до `victory` за 58 fixed-шагов: точное совпадение `traceFrames`/событий/`finalSnapshot` с записанной трассой `GameRuntime`, golden `traceHash`/`eventSummary`/скриншоты фаз `title→menu→level→victory`, отсутствие `fetch`/внешних URL в бандле, data-URL изображения, бюджеты времени загрузки/прогона и размера бандла, мост логики (`53` вызова `readInput`, `returned`) и аудио-события (`music:mainTheme`, `sfx:missionSelect`/`titleCue`), повторный прогон даёт идентичные состояние/события/скриншоты; (4) без `?demo=1` — `boot→title` без сети; (5) дифференциальная сверка `GameLogicBridge`/`RemakeLogicRuntime` и `runM68kEmulator` по маскам ввода (RAM/регистры/записи); (6) опциональный `skipIf`-тест реального `workspace/extracted/dune/remake/pack.json` — аудит/бюджеты, headless-демо до терминальной фазы без сети, детерминизм двух прогонов.
- Документация: `knowledge/browser-remake.md` (раздел 7.7), `AGENTS.md`, `README.md`. Границы: headless-аналог проверяет реальный бандл и Canvas-растеризацию мока, но не настоящий браузерный WebAudio/GPU/шрифты; реальный ROM-тест опционален и скипается без `workspace/extracted`.

#### ~~Этап 7.8: Экспорт, упаковка и документация~~ (реализовано)

**Что делаем:**

- CLI `build-remake <game>`/`export-remake-pack` — генерация `workspace/extracted/<game>/remake/` и статической сборки для публикации; режим локального сервера для предпросмотра; связка с существующим `web`-просмотрщиком (ссылка на ремейк, без смешивания статического просмотрщика и рантайма).
- Документация: `knowledge/browser-remake.md` (формат пака, архитектура рантайма, ограничения, как добавлять игру), обновление `AGENTS.md`/`README.md`; соблюдение правила «извлечённые данные не коммитим».
- Финальная проверка этапа: `npm test`, `npm run typecheck`, `npm run build`, сборка web-рантайма и smoke-тест статической сборки.

**Результат:** одной командой из ROM/конфига получается статический браузерный ремейк-пак и готовая к запуску сборка; документация описывает полный маршрут.

**Реализовано (7.8):**

- `src/core/remake-build.ts`: `buildRemakeWeb` экспортирует пак и собирает самодостаточный каталог `extracted/<game>/remake/web/{index.html, runtime.js, build.json}` — Vite IIFE-бандл со встроенными паком и ассетами (data URL), `buildRemakeIndexHtml`, `collectRemakeBundleAssets`, `bundleRemakeRuntime`; `build.json` (`RemakeWebBuildManifest`, `schemaVersion: 1`: `game/title/pack/packSha256/embedded/assets/index/runtime/warnings`) с SHA-256 и размерами; проверки путей/symlink внутри `extracted`, детерминированный вывод, без ROM/Node/сети.
- CLI: `build-remake [game] [--serve] [--port <port>] [--host <host>]` (`--serve` поднимает локальный `startWebServer` и печатает `Remake preview: <url>/remake/<game>/`) и `export-remake-pack [game]` (алиас `remake` — только пак); npm-скрипты `build-remake`/`export-remake-pack`; `remake` больше не предупреждает об отсутствующем `sounds/sound_bank.json`.
- `src/web/server.ts`/`pages.ts`: маршрут `/remake/<game>/` (и `/remake/<game>/<file>` с белым списком расширений) раздаёт `remake/web/` с отдельной CSP (`script-src 'self'`, `img-src data:`, `media-src data: blob:`, `connect-src data:`), 404 с подсказкой `build-remake`; `/game/<game>/` показывает карточку «Ремейк» со ссылкой или подсказкой, главная — бейджи `remake web`/`remake pack`; статический просмотрщик и рантайм не смешиваются.
- Тесты `tests/remake-build.test.ts`: сборка/манифест/детерминизм, отсутствие внешних URL и data URL ассеты, headless-запуск собранного `runtime.js` без сети (фаза `title`), раздача через web-сервер (CSP, ссылки, 404, traversal), CLI smoke `build-remake`/`export-remake-pack` и валидация опций.
- Документация: `knowledge/browser-remake.md` (раздел 7.8 — итоговый формат пака/рантайма, публикация/предпросмотр, ограничения, «как добавить игру»), `AGENTS.md`, `README.md`; извлечённые данные и `remake/web/` не коммитятся (копируются во внешний дистрибутив).

### Порядок и зависимости

`7.1 → (7.2 ∥ 7.3 ∥ 7.4) → 7.5 → 7.6 → 7.7 → 7.8`

- 7.1 фиксирует контракт, без которого параллельные экстракторы и рантайм разойдутся.
- 7.2–7.4 можно вести параллельно после 7.1: спрайты/уровни питают рендерер, звук — аудио-модуль рантайма.
- 7.5 опирается на рантайм-память и расширенный эмулятор для сверки; 7.6 собирает всё в играбельный срез; 7.7 и 7.8 закрепляют результат и упаковку.
- Ориентир суммарно: ~4–6 недель; закрытие каждого подэтапа — только зелёными `test + typecheck + build`.

### Критерии готовности Этапа 7

- Ремейк-пак версионируется, валидируется zod-схемой и не содержит ROM; рантайм читает только пак.
- Извлекаются спрайты/анимации, уровни/коллизии, FM/PSG-музыка и SFX; логика исполняется в браузере с проверкой против эталонной трассы эмулятора.
- Вертикальный срез Dune проходится в браузере по детерминированному реплею без Node, сервера и эмулятора ROM.
- Тесты, typecheck, build и smoke-сборка статического рантайма зелёные; документация обновлена.

## Этап 8: Горизонт (потом)

- Поддержка других консолей (NES, SNES, Game Boy) (по вопросам)
- Экспорт в современные движки (Godot, Unity) через JSON-конфиги на основе формата Remake Pack
- Дополнительные целевые игры и расширение универсальности экстракторов
