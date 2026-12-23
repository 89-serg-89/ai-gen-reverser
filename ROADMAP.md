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

- `services/extractor/src/core/m68k.ts`: парсер вывода `r2 pd` и детерминированный конвертер функции M68k → валидный TS-модуль (state machine `switch(pc)`, `M68kMemory`, регистры/флаги/хелперы, `TODO(unsupported)` для неизвестных инструкций)
- `LogicConverterTool` (`translate_m68k_function`): r2 `DisassemblerTool` (инжектируемый для тестов) → `{ savedPath, name, address, endAddress, instructionCount, typescript, warnings, signatures, suggestedName }`, запись только в `workspace/extracted/`
- CLI `analyze-function <rom> <address> [instructionCount] [outputPath]` → `extracted/<game>/logic/sub_<addr>.ts`
- `knowledge/m68k-to-ts.md`: соглашения, поддержанные инструкции, ограничения и шаблоны Genesis-логики; тесты `tests/m68k.test.ts`, `tests/logic-converter-tool.test.ts`

**Этап 5.2 (реализовано):**

- `services/extractor/src/core/logic.ts`: детерминированный анализ сигнатур функций (`controller-read`, `vblank-wait`, `main-loop`, `jump-table`, `math`, `struct-access`), авто-подсказки имён (`readJoystickInput`, `waitForVBlank`, `mainLoop`, `calculateCombat`, `updateUnitPosition`) и скан сырого ROM на ссылки к портам контроллеров/VDP (`scanRomForSignatureCandidates`)
- `LogicAnalyzerAgent`: план из `logic.functions` конфига (zod-валидация, запрет `sub_<addr>`), LLM-поиск с сигнатурами/инструментами r2 и feedback-повторами, либо детерминированный скан сигнатур; перевод M68k → TypeScript с комментариями `Description`/`Note: Detected signature ...`, осмысленное авто-именование, атомарная запись `extracted/<game>/logic/<snake_name>.ts` и ассеты `type: "logic"`
- `TeamLeadAgent`: итеративный пайплайн — один план и запуск `LogicAnalyzerAgent` для каждой ключевой функции; CLI `analyze-logic <rom> [function-name]`
- `knowledge/logic-patterns.md`: шаблоны чтения джойстика, главного цикла/VBlank, структур юнитов, боя, jump-таблиц, конфиг `logic.functions`, правила имён и ограничения; тесты `tests/logic-analysis.test.ts`, `tests/logic-analyzer-agent.test.ts`, CLI smoke

**Этап 5.3 (реализовано):**

- `FullReverseAgent` (`full-reverse`): единый пайплайн — инспекция ROM + графика (`AssetHunterAgent`) + звук (детекция Z80-драйвера + `SoundHunterAgent`) + логика (`TeamLeadAgent`); секции независимы, ошибки не прерывают остальные и попадают в отчёт, но делают `manifest.ok = false`
- `packages/contracts/src/full-report.ts`: машиночитаемый `FullReverseManifest` (`schemaVersion`, `header: RomInfo`, секции `graphics`/`sound`/`logic` со статусами `ok`/`partial`/`failed`, `assets`, `warnings`) и детерминированный `renderFullReportMarkdown` → `extracted/<game>/manifest.json` + `extracted/<game>/report.md` (Summary, секции, ассеты, предупреждения)
- CLI `full-reverse <rom>`: печатает пути/метаданные секций, `Report:`/`Manifest:`, при успехе `Full reverse (ok): ...` и код 0; при ошибках секций отчёт всё равно записан, CLI печатает ошибки и завершается кодом 1
- Тесты: `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`, `tests/cli-full-reverse.test.ts`; документация — `AGENTS.md`, `README.md`

**Межфункциональный граф вызовов (реализовано, 6.6):**

- `services/extractor/src/core/call-graph.ts`: детерминированное извлечение прямых `JSR`/`BSR`-вызовов и `JMP`-хвостовых переходов, разрешение целей в имена функций по старту/диапазону, `unresolvedTargets` и циклы (SCC/самовызовы алгоритмом Тарьяна); `buildCallGraph`, `extractM68kCallSites`, `callGraphSummary`
- `LogicConverterTool`/`services/extractor/src/core/m68k.ts`: `callTargets` добавляет в TS именованные комментарии `// jsr -> <name> (0x...)` без изменения семантики вызова, результат возвращает `calls`
- `LogicAnalyzerAgent`/`TeamLeadAgent` передают имена целей из плана и возвращают `callGraph`; `FullReverseAgent` пишет его в `manifest.logic.callGraph`, `report.md` получает секцию `### Call graph`; CLI печатает сводку графа
- Тесты: `tests/call-graph.test.ts`, дополнения в `tests/logic-converter-tool.test.ts`, `tests/logic-analyzer-agent.test.ts`, `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`; документация — `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md`, `AGENTS.md`

**Результат: Набор TS-функций `readJoystickInput()`, `updateUnitPosition()`, `calculateCombat()` с комментариями**

## ~~Этап 6: Полировка (фоном)~~ (реализовано)

- ~~Structured outputs (json_schema) для надёжности ответов LLM~~ (реализовано: `services/extractor/src/core/structured-output.ts`, `ChatOptions.responseFormat` в `LLMProvider`, fallback без `response_format` для несовместимых провайдеров)
- ~~RAG на `knowledge/` — агент сам подтягивает документацию по VDP/звуку~~ (реализовано, 6.2: `services/extractor/src/core/knowledge.ts` — детерминированный BM25-подобный поиск по секциям Markdown, `KnowledgeSearchTool` (`search_knowledge`) в LLM-агентах, автоподстановка контекста в discovery-промпты, CLI `search-knowledge`)
- ~~`EmulatorStateTool` для валидации гипотез агента (запуск M68k эмулятора на N тактов)~~ (реализовано, 6.3: `services/extractor/src/core/m68k-emulator.ts` — детерминированный эмулятор подмножества 68000 (ROM + 64KB RAM + логирование I/O, сырые опкоды, регистры/флаги/trace/приближённые такты); `EmulatorStateTool` (`emulate_m68k`) + CLI `emulate <rom> [address] [maxSteps] [output-path]`; интеграция в LLM-discovery `LogicAnalyzerAgent`; документация `knowledge/emulator.md`)
- ~~Веб-интерфейс для просмотра извлечённых ассетов~~ (реализовано, 6.4: `services/studio/src/server.ts` + `services/studio/src/pages.ts` — локальный HTTP-просмотрщик `web [port] [host]` на `node:http`: список игр из `workspace/extracted`, каталог игры с `manifest.json`/`report.md`, превью PNG, палитр, JSON, Markdown, TS-логики и MIDI, безопасная раздача/экранирование; тесты `tests/web-viewer.test.ts`)
- ~~Поддержка дополнительных форматов сжатия (Nemesis, Enigma, Kosinski)~~ (реализовано, 6.5: `decodeKosinski`/`decodeNemesis`/`decodeEnigma` в `services/extractor/src/core/gfx.ts`, форматы `kosinski`/`nemesis`/`enigma` в `TileDecoderTool`, `TitleScreenConfig` и structured outputs; документация `knowledge/compression-algorithms.md`; тесты `tests/gfx-compression.test.ts`, интеграция в `tests/tile-decoder.test.ts`)
- ~~Межфункциональный граф вызовов и переименование `JSR`-целей~~ (реализовано, 6.6: `services/extractor/src/core/call-graph.ts` — узлы/рёбра/`unresolvedTargets`/`cycles`, `callTargets` в `LogicConverterTool` для именованных комментариев вызовов, `callGraph` в `LogicAnalyzerAgent`/`TeamLeadAgent`/`FullReverseAgent`, секция `### Call graph` в `report.md`, сводка в CLI; тесты `tests/call-graph.test.ts` + дополнения в существующих; документация `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md`)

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
- **Два контура:** `packages/runtime/src/remake/` — браузерный рантайм без Node-зависимостей (TypeScript + HTML5 Canvas 2D/WebGL, сборка статики); `services/extractor/src/tools`/`services/extractor/src/agents`/`src/core` — расширение экстракторов и схем, которые готовят пак.
- **Один источник схем:** zod-схемы пака и секций конфига в `packages/contracts/src`/`src/core`, из них же типы рантайма; невалидный/частичный пак деградирует с понятной ошибкой, как `manifest.json` в веб-просмотрщике.
- **Детерминизм и проверяемость:** рантайм по фиксированным входным событиям даёт одинаковое состояние; фикстуры для тестов — синтетический ROM, реальный ROM — опционально через `skipIf`.

### Поэтапный маршрут

#### ~~Этап 7.1: Контракт данных ремейка и каркас браузерного рантайма~~ (реализовано)

**Что делаем:**

- `packages/contracts/src/remake-pack.ts`: zod-схема `RemakePack` (`schemaVersion`, `game`, `palettes`, `tilesets`, `sprites`, `scenes`/`levels`, `audio`, `logic`, `assets`, `warnings`) + типы; расширение `GameConfig` новыми секциями (или отдельный `remake`-блок с обратной совместимостью).
- `packages/runtime/src/remake/` — каркас рантайма: загрузчик пака, игровой цикл с фиксированным шагом, Canvas 320×224 с целочисленным масштабированием, рендер статического заглавного экрана из существующих `palette.json`/тайлов, ввод клавиатуры/геймпада, статическая сборка (`npm run build:web`, без Node в браузере).
- Команда `remake [game]`/экспорт пака из уже извлечённых `graphics`/`sounds`/`logic` (пока без новых экстракторов) и тесты схемы/загрузчика.

**Результат:** статическая страница открывается в браузере и показывает заглавный экран Dune из пака ремейка; `npm test` + `typecheck` + `build` зелёные.

**Реализовано (7.1):**

- `packages/contracts/src/remake-pack.ts`: zod-схема `RemakePack` (`schemaVersion: 1`, `game`, `title?`, `viewport`, `palettes`, `tilesets`, `sprites`, `scenes`, `levels`, `audio`, `logic`, `assets`, `warnings`) с проверкой перекрёстных ссылок (asset/palette/track/scene), безопасных относительных путей и уникальности id; типы выводятся из схемы, `GameConfig` получил обратно совместимый блок `remake` (`title`, `titleMusic`, `viewport`)
- `services/builder/src/remake-export.ts` + CLI `remake [game]`: экспорт `workspace/extracted/<game>/remake/pack.json` и копий ассетов (`assets/graphics`, `assets/sounds`, `assets/logic`) из уже извлечённых `manifest.json`/PNG/палитры/MIDI/TS-логики без ROM, r2 и LLM; пути из манифеста проверяются на выход за `extracted/<game>` и symlink-escape, отсутствующие/небезопасные ассеты дают `warnings` и деградацию; `romPath`/ROM-байты в пак не попадают
- `packages/runtime/src/remake/`: браузерный рантайм без Node-зависимостей — загрузчик/валидация пака и хранилище ассетов (`pack-loader.ts`), фиксированный шаг 1/60 с ограничением кадра (`game-loop.ts`), ввод клавиатуры/геймпада (`input.ts`), Canvas 2D-рендер статической сцены с целочисленным масштабированием (`renderer.ts`), точка входа `main.ts` + `index.html`
- `scripts/build-web.mjs` + `npm run build:web`: Vite-сборка IIFE-бандла `dist/web/runtime.js` и `dist/web/index.html` со встроенными паком и ассетами (data URL), пригодная для открытия без сервера/Node/ROM
- Тесты: `tests/remake-pack.test.ts` (схема, перекрёстные ссылки, загрузчик, фиксированный шаг, ввод, рендер, экспортёр) и CLI smoke `remake` в `tests/cli-inspect.test.ts`; документация — `AGENTS.md`, `README.md`, `knowledge/browser-remake.md`

#### ~~Этап 7.2: Спрайты, анимации и атласы~~ (реализовано)

**Что делаем:**

- Декодирование спрайтов Genesis: VDP SAT-записи, 4bpp-тайлы спрайтов, палитровые линии, flips, приоритет; `SpriteExtractorTool` + конфиг `graphics.sprites`/`scenes` (адреса тайлов, SAT/списка спрайтов, палитр).
- Формат атласов: PNG-атлас + JSON (кадры, origin, размер, hitbox, длительности анимаций, палитровая линия), сборка спрайт-листов и анимаций; поддержка Dune-форматов и существующих декодеров сжатия.
- Рантайм: спрайтовый рендерер, проигрывание анимаций, сортировка по слоям/приоритету, тестовые сцены; расширение `knowledge/` (`vdp-registers.md` — спрайты/SAT) и юнит-тесты на синтетической фикстуре.

**Результат:** спрайты и анимации извлекаются в атлас, рантайм рисует анимированные объекты поверх фона с корректными палитрами и флипами.

**Реализовано (7.2):**

- `services/extractor/src/core/sprites.ts`: парсер SAT (`parseSatEntry`/`parseSatTable`: Y/link, size/tile, priority/palette/vflip/hflip, X, координаты −128, обход link-цепочки/циклы), `definitions`-записи, column-major композиция 4bpp тайлов с прозрачным цветом 0, палитровыми линиями и flips, чтение CRAM-сегментов, декодирование тайлов всеми форматами (`dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`), сборка PNG-атласа + JSON (`spriteAtlasSchema`: frames/origin/hitbox/paletteLine/priority/animations) полочной упаковкой
- `SpriteExtractorTool` (`extract_sprites`) + CLI `extract-sprites <rom> [sprite]`: валидация `graphics.sprites` zod-схемой, запись `extracted/<game>/graphics/sprites/<name>.{png,json}` через path-guard
- Пак ремейка: `sprites[] = { id, asset, metadata, width, height, animations[], paletteId? }`, `scenes[].sprites[] = { spriteId, animation?, x, y, layer: "back"|"front", zIndex, hflip, vflip, playing }`; `remake` копирует атласы (`assets/sprites/`) и размещения из `remake.sceneSprites` с warnings на отсутствующие/невалидные ссылки
- Рантайм: `packages/runtime/src/remake/sprite-runtime.ts` — детерминированное проигрывание анимаций (loop по модулю, non-loop держит последний кадр), `drawSceneWithSprites` (фон → слой back → фоновая картинка → слой front, сортировка layer/zIndex, frame-подпрямоугольник, origin, hflip/vflip через Canvas-трансформации), `computeSpriteHitboxScreenRect`; `renderer.ts` расширен `drawSceneBackground`/трансформациями; `main.ts` загружает JSON/PNG атласов из data URL и продвигает анимации на фиксированном шаге
- Документация: `knowledge/vdp-registers.md` (SAT/спрайты, атлас, конфиг, кратко тайлмапы/скролл/DMA), обновлены `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/sprites.test.ts` (SAT/композиция/атлас/схема/инструмент/рантайм/экспорт), CLI smoke `extract-sprites` и валидация `graphics.sprites` в `tests/games-configs.test.ts`

#### ~~Этап 7.3: Уровни, тайлмапы, прокрутка и коллизии~~ (реализовано)

**Что делаем:**

- `LevelExtractorTool` + конфиг `levels`/`scenes`: plane-тайлмапы (включая Dune chunk-list), метатайлы/чанки, размеры, слои, parallax/scroll-параметры, палитровые циклы, HUD/шрифты (тайлы + таблица), карты коллизий.
- Рантайм: загрузка сцены/уровня, камера, многослойный скролл (background/foreground), проигрывание палитровых циклов, отрисовка HUD, API запросов коллизий для логики; фикстура + golden-проверка рендера.
- Документация `knowledge/vdp-registers.md` (тайлмапы, скролл, окно, DMA).

**Результат:** извлечённый уровень Dune (или синтетической фикстуры) рендерится в рантайме со скроллом/слоями и картой коллизий; PNG-эталон совпадает с ожидаемым.

**Реализовано (7.3):**

- `services/extractor/src/core/levels.ts`: декодирование plane-тайлмапов всеми форматами (`none`, `dune-lzss`, `dune-lzss-list`/`decodeDunePlaneStream`, `kosinski`, `nemesis`, `enigma`), разворачивание метатайлов (`layer.metatiles`), сборка level-ассета (`levelSchema` в `packages/contracts/src/remake-pack.ts`: тайлы в base64 4bpp, `paletteLines`, слои `background`/`foreground`/`hud` с `scroll {factorX, factorY, autoX, autoY, wrapX, wrapY}`, `tileBase`/`transparentColor0`/`skipZeroCells`, карта коллизий `solid[]`, палитровые циклы, `spawn`) и превью-кадра
- HUD/шрифты: `hud.font` (`firstChar`/`tileOffset` или явная `table`, `advanceTiles`, `lineHeightTiles`) + `hud.texts` компилируются в экранный слой `role: "hud"` (не зависит от камеры)
- `LevelExtractorTool` (`extract_levels`) + CLI `extract-levels <rom> [level]` (+ шаг в `extract-all`): запись `extracted/<game>/levels/<name>.{json,png}` через path-guard; валидация `levels` zod-схемой
- Рантайм: `packages/runtime/src/remake/level-renderer.ts` — детерминированный программный рендерер RGBA (слои background→foreground→hud, камера, параллакс, автопрокрутка, wrap, палитровые циклы `applyPaletteCycles`, flips/палитровые линии/прозрачный 0); `packages/runtime/src/remake/level-runtime.ts` — `createLevelRuntime`, `advanceLevelRuntime` (ввод/камера/время, clamp к границам), `setLevelCamera`, `renderLevelRuntime`, API коллизий (`isSolidLevelTile`/`isSolidLevelPixel`/`levelRectCollides`/`moveLevelRect` с раздельным разрешением по осям); `main.ts` грузит JSON уровней из пака и рендерит level-сцены (камера стрелками/WASD, спрайты поверх)
- Пак/экспорт: `scenes[].levelId` (background теперь опционален при levelId), `levels[] = { id, sceneId?, title, width, height, asset }`, `remake` копирует `assets/levels/<name>.json` (+PNG-превью), добавляет палитру `level_<name>` и сцену `kind: "level"` из `levels.<name>` (`sceneId`, `title`, `music`)
- Документация: `knowledge/vdp-registers.md` (тайлмапы/скролл/уровень/коллизии/HUD), `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/levels.test.ts` (синтетическая фикстура: plane/`dune-lzss-list`/метатайлы, HUD, циклы, коллизии, golden SHA-256 кадра, рантайм, экспорт), CLI smoke `extract-levels` в `tests/cli-inspect.test.ts`, валидация `levels` в `tests/games-configs.test.ts`

#### ~~Этап 7.4: Звук ремейка — FM/PSG, SFX и браузерное воспроизведение~~ (реализовано)

**Что делаем:**

- Извлечение YM2612-патчей (операторы, множители, огибающие, feedback/algorithm, LFO), последовательностей каналов, PSG-треков, SFX/PCM и 60Hz effect-clock треков (`0x6d`) — расширение `services/extractor/src/core/midi.ts`/`services/extractor/src/core/sound.ts`, новые секции конфига `sounds.sfx`/`sounds.patches`, `extract-audio`/расширение `SoundHunterAgent`.
- Единый `SoundBank` JSON (музыка, SFX, патчи, события) и два режима воспроизведения: детерминированный рендер в аудиофайлы (WAV/OGG) для ассетов и/или лёгкий TS-синтезатор YM2612+PSG в WebAudio/AudioWorklet; MIDI-экспорт сохраняется.
- Рантайм-менеджер аудио: музыка с циклами и сменой треков, SFX по событиям, громкость/пауза; тесты парсинга и детерминированного рендера (эталонные чанки/хэши).

**Результат:** главная тема (с корректным intro+loop) и хотя бы один SFX слышимо звучат в браузере без MIDI-плеера и внешних ассетов; FM/PSG-синтез — детерминированная приближённая модель YM2612/SN76489 (алгоритмы, feedback, TL, дБ-огибающие, pan/LFO, PSG-аттенюатор/огибающие), а не побитовая эмуляция и не гарантия идентичного оригиналу тембра.

**Реализовано (7.4):**

- `services/extractor/src/core/midi.ts`: `parseGemsSongDetailed` (velocity из CVOL на момент ноты + global volume; pan `0x6A`, SFX-триггеры `0x62`, управляющие события `0x66/0x67/0x69/0x6B/0x6C/0x6E/0x72 selector 0..3`, loop-регион `0x64 0x7F..0x65`, frame-clock `0x6D` треки, `gemsTickToSeconds` по карте темпов) без изменения существующего MIDI-экспорта
- `packages/contracts/src/sound-bank.ts`: браузерно-безопасная zod-схема `SoundBank` (`schemaVersion: 2`, `patchSets[]`: FM-патчи YM2612 (`lfo`, `feedbackAlgorithm`, `panFms`, 4 оператора `dtMul/tl/ksAr/amD1r/d2r/d1lRr`), PSG tone/noise, DAC-патчи, структурированные `psgInstruments` (offset + шаги `durationTicks`/`delta`), 8-bit PCM-сэмплы с `flags/rate/loop`, `warnings[]`; `songs[]`: музыка/SFX, frame-clock, `loopStartSeconds`/`loopEndSeconds`, tempoEvents, tracks, notes с секундами/pan/instrument, `sfxTriggers[]`, `events[]`, `warnings[]`) + `parseSoundBank`/`validateSoundBank`
- `services/extractor/src/core/audio-extract.ts`: разбор GEMS patch table с записями переменной длины по типу/offset'ам (0x27/7/2/1 байт, unknown type `0x63` → warning и пропуск), PSG-таблицы переменной длины по offset'ам и терминатору `0x00`, DAC-таблицы (12-байтные записи + PCM + flags/rate), сборка единого SoundBank из `sounds.patches`/`sounds.music`/`sounds.sfx`, обрезка повторов по loop-региону, ранний STOP без хвоста тишины, warnings об отсутствующих DAC-сэмплах/special mode; `renderSoundBankSongToWav`
- `packages/runtime/src/core/audio-synth.ts`: детерминированный компактный синтезатор YM2612 (4-op FM, 8 алгоритмов с исправленным alg 6, feedback, DT/MUL, TL 0.75 дБ/ед., дБ-огибающие с таблицей EG-скоростей, D1R=0/D2R=0 удерживают уровень, D1L до −93 дБ, KS, LFO/AMS/FMS, стерео `panFms`) + SN76489 PSG (tone/noise, 4-битный аттенюатор 2 дБ/шаг, 15-битный LFSR, огибающая и pitch-последовательности `psgInstruments`) + DAC-сэмплы (`rate`/`loop`); инкрементальный `SongSynthesizer` (`render` — сырой микс, `resetToLoop`, микрофейд на границе), `renderSongToPcm` (один мягкий лимитер), `encodeWavPcm16` (браузерно-безопасен)
- Конфиг: `sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? }`, `sounds.sfx.<key> { bankAddress, songId, durationTicks?, patches?, loop? }`, `sounds.music.<key>.patches?`; для Dune добавлены наборы `title`/`mission` и SFX `titleCue`/`missionSelect`
- CLI `extract-audio <rom> [track-or-sfx]` (и `npm run extract-audio`): SoundBank JSON → `extracted/<game>/sounds/sound_bank.json`, WAV-рендер треков (44100 Hz) → `sounds/rendered/<key>.wav`; `SoundHunterAgent` пишет SoundBank JSON и возвращает `soundBankPath`/`sfx`/`patchSets`
- Ремейк-пак/рантайм: `audio.soundBank?` + `audio.sfx[]`/`audio.patches[]` со ссылкой на SoundBank-ассет, `remake` копирует `sound_bank.json` в `assets/sounds/`; `packages/runtime/src/remake/audio-runtime.ts` — `AudioEngine` (музыка с циклом в loop-регион/сменой/паузой, SFX по событиям, громкость, один лимитер на выходе) + браузерный адаптер `attachBrowserAudioOutput` (WebAudio AudioWorklet с fallback на AudioBuffer); `main.ts` играет музыку сцены, SFX клавишами 1..N, пауза P
- Документация: `knowledge/sound-drivers.md` (формат патчей/DAC/SFX и SoundBank), `knowledge/browser-remake.md`, `AGENTS.md`, `README.md`
- Тесты: `tests/audio.test.ts` (патчи/таблицы переменной длины/unknown type/SoundBank v2/per-note velocity/loop/ранний STOP/события/огибающие/panFms/LFO/alg 6/PSG/DAC/детерминизм рендера/WAV/AudioEngine/экспорт + metadata-only golden Dune при наличии локального ROM), CLI smoke `extract-audio` в `tests/cli-sound.test.ts`, общий tsc-билд `tests/global-setup.ts`

#### ~~Этап 7.5: Логика как исполняемая модель и данные игры~~ (реализовано)

**Что делаем:**

- Исполняемая модель вместо самодостаточных state machine: рантайм-память `RemakeMemory` (RAM/ROM-регионы, контроллер, звук, кадровый тик/VBlank), реальные межфункциональные вызовы по графу, разрешение косвенных `JSR`/`JMP` и jump-таблиц, таблиц данных; конвертер/интерпретатор 68000-подмножества с абстракцией I/O-бэкенда (render/input/sound) вместо заглушек.
- Расширение эмулятора для валидации: пошаговый/покадровый режим, инъекция ввода, снимки RAM, трассировка памяти и точек входа; инструменты/агент поиска данных игры (`GameplayAnalyzerAgent`/`DataTableTool`): таблицы объектов, параметры сущностей, скрипты, ИИ, уровни, правила боя, константы.
- Секции конфига `gameplay`/`logic.data`: описание сущностей, статов, таблиц, начального состояния уровня; zod-валидация; отчёт о непокрытых инструкциях/неразрешённых целях.

**Результат:** ключевые механики (ввод → движение → коллизии/бой → HUD) исполняются в TS-рантайме, а трассы состояния/RAM совпадают с эталонным прогоном эмулятора на скриптованных входах в заданном допуске; в ключевых путях нет `TODO(unsupported)`.

**Реализовано (7.5):**

- `services/extractor/src/core/m68k-emulator.ts` сделан браузерно-безопасным (`Uint8Array` вместо Buffer, экспортируемые `M68kMemoryBus`/`M68kState`), добавлен покадровый режим (`maxFrames`/`cyclesPerFrame`, stop reason `frame-limit`), инъекция ввода контроллеров по кадрам (`inputFrames`, `frameCounter` в RAM), снимки 64KB RAM (`snapshots` с `ramBase64`), трассировка точек входа (`entryPoints` → `entryHits`) и чтений/записей памяти CPU (`memoryTrace` с фильтром адресов/лимитом); `EmulatorStateTool`/`emulate_m68k` принимает новые аргументы и отдаёт их в JSON
- `services/extractor/src/core/remake-logic.ts` (браузерно-безопасно): `RemakeMemory` (64KB work RAM `0xFF0000–0xFFFFFF`, регионы кода/данных, контроллеры `0xA10003/05/07`, I/O-бэкенд input/VDP/sound, `tickFrame()` с VBlank-счётчиком и `onFrame`), `RemakeLogicRuntime` — загружает окна кода функций из `logic/program.json` и исполняет их тем же `M68kState` (реальные JSR/RTS между функциями, косвенные `JMP (An)` и jump-таблицы через регионы данных, сентинел возврата, `registers`/`trace`/остановы, снимки RAM); `LogicConverterTool` возвращает `codeHex` (образ окна инструкций из `buildM68kCodeImage` в `services/extractor/src/core/m68k.ts`), `LogicAnalyzerAgent` пишет `extracted/<game>/logic/program.json` (`functions[].codeHex`, `unresolvedTargets`, `warnings` без `TODO(unsupported)`-отчёта в ключевых путях)
- `packages/contracts/src/gameplay.ts` + `packages/contracts/src/types.ts`: zod-схемы `gameplay` (`entities`/`initialState`/`rules`) и `logic.data` (`tables`/`constants`/`entryPoints`), `extractDataTable` (u8/i8/u16/i16/u32/i32, проверка границ ROM), `buildGameplayAsset`/`gameplayAssetSchema` (нормализованные сущности/размещения/таблицы/константы/точки входа + warnings о неизвестных типах); `DataTableTool` (`extract_data_table`, CLI `extract-data-table`) пишет `extracted/<game>/logic/data_tables.json`; `GameplayAnalyzerAgent` (CLI `analyze-gameplay`, шаг `extract-all`) пишет `extracted/<game>/gameplay/gameplay.json`
- Remake Pack (`packages/contracts/src/remake-pack.ts`): `logic.program`/`logic.gameplay` (ссылки на ассеты) + zod-схема `remakeLogicProgramSchema`/`parseLogicProgram` (проверка ключей, диапазонов, длины `codeHex`); `remake-export.ts` копирует `assets/logic/program.json` и `assets/gameplay/gameplay.json`, битые файлы → `warnings` и деградация, предупреждения программы/неразрешённые цели попадают в `warnings` пака; `packages/runtime/src/remake/main.ts` загружает `gameplay.json` (с этапа 8.4 `logic/program.json` в Runtime не исполняется: эмулятор и `RemakeLogicRuntime` перенесены в Extractor)
- Документация: `knowledge/browser-remake.md` (раздел 7.5: формат программы/данных, исполняемая модель, сверка с эмулятором, ограничения), `AGENTS.md`, `README.md`; тесты `tests/gameplay-logic.test.ts` (схемы/таблицы/инструмент/агент, `RemakeMemory`/I/O, исполнение JSR/косвенного JMP/jump-таблицы, равенство состояния с M68k-эмулятором, покадровый режим/снимки/entryHits/memoryTrace, экспорт в пак), CLI smoke `analyze-gameplay`/`extract-data-table`

#### ~~Этап 7.6: Игровой цикл и вертикальный срез (5–7 дней)~~

**Что делаем:**

- Рантайм-игровой слой: состояния (boot/заглавный экран/меню/уровень/пауза/game over/победа), система сущностей, физика/коллизии, камера, маппинг ввода, HUD, правила игры, переходы сцен, рестарт.
- Адаптер целевой игры (`services/studio/src/games/<id>/`): связывает извлечённые данные/логику с рендерером и аудио; вертикальный срез на Dune — заглавный экран → старт миссии → игровой процесс → условие победы/поражения.
- Скриптованные сценарии/демо-режим для проверки, базовая производительность 60 FPS на Canvas.

**Результат:** играбельный вертикальный срез в браузере: управление с клавиатуры/геймпада, спрайты/уровень/звук/логика работают вместе, без Node/ROM/сети в рантайме.

**Реализовано (7.6):**

- `packages/runtime/src/remake/game-runtime.ts` (браузерно-безопасно): `GameRuntime` — детерминированный конечный автомат `boot → title → menu → level ⇄ pause → gameOver/victory` с рестартом/возвратом, система сущностей из `gameplay.entities`/`initialState` (фракции, hp/статы, скорость, дальность, кулдауны), движение игрока с нормализацией диагонали/границами арены, преследование/контактный и дальний бой врагов, снаряды, сбор предметов, коллизии с уровнем (`moveLevelRect`/`isSolidLevelPixel`), камера с clamp, правила `defeatEnemies`/`collectAll`/`reachGoal`/`surviveMs` и поражение `playerDead`/`timeout`, HUD/подсказки, события `music`/`sfx`/`phase`/`victory`/`defeat`/`shot`/`entityDefeated`; `runGameReplay`/`replayInputAt`/`replayLength` — детерминированные скриптованные реплеи; `snapshot()` для регрессий.
- `packages/contracts/src/gameplay.ts`: `GameplayAsset.rules` (строковые `player`/`damageFormula`/`victoryCondition`/`defeatCondition` из `gameplay.rules`, обратная совместимость — отсутствующее поле даёт `{}`); `GameConfig` Dune дополнен боевыми сущностями `missile` (игрок) и `raider` (враг), миссией из 3 размещений, `missionMs` и правилами победы/поражения.
- Адаптеры `services/studio/src/games/`: `generic.ts` (`createGenericSlice`, вывод правил из `gameplay.rules`/констант/переменных, подключение level-сцены/фона, музыки сцен), `dune/index.ts` (`createDuneSlice`: fallback-сущности/позиции, анимации по атласам, звуковые id `missionSelect`/`titleCue`, Dune-подписи), `dune/demo.ts` (`DUNE_DEMO_SCRIPT`), `index.ts` (реестр адаптеров и демо-скриптов).
- Рантайм/браузер: `packages/runtime/src/remake/entity-renderer.ts` (отрисовка динамических сущностей из атласов с камерой/origin/flips/zIndex, снаряды), `overlay.ts` (HUD-панель/подсказки), `main.ts` переписан на `GameRuntime` + адаптер: фазы/сцены/уровень/сущности/HUD/события аудио (музыка/пауза/SFX), `?demo=1` проигрывает скриптованный демо-реплей; `sprite-runtime.ts` экспортирует `drawAtlasFrame`/`resolveSpriteAnimationFrameAtTime`. С этапа 8.4 `GameLogicBridge` перенесён в Extractor (`services/extractor/src/core/logic-bridge.ts`), а адаптеры игры — в Studio (`services/studio/src/games/`, внедряются через `virtual:remake-game`); статус Runtime показывает фазу/HP/врагов/аудио без строки Logic.
- Тесты: `tests/game-slice.test.ts` (автомат фаз/пауза/рестарт, поражение/таймаут/дальний бой, коллизии/камера, детерминизм и реплеи, Dune-срез и демо до победы, fallback/поражение, generic-правила/level-сцена, рендер сущностей/HUD, мост логики, валидность конфига Dune); документация — `knowledge/browser-remake.md` (раздел 7.6), `AGENTS.md`, `README.md`.

#### ~~Этап 7.7: Дифференциальная валидация и регрессии (3–5 дней)~~ (реализовано)

**Что делаем:**

- Headless-прогон браузерного рантайма (Playwright или аналог) по детерминированным входным реплеям; сравнение с эталоном из M68k-эмулятора/записанных трасс состояния, скриншотов и аудио-событий.
- Тесты: синтетическая фикстура в CI, реальный ROM — опционально (`skipIf`); визуальные/поведенческие регрессии, проверка отсутствия сетевых запросов и ROM в паке, бюджеты размера/времени загрузки.

**Результат:** скриптованный реплей стабильно проходит в CI; изменения экстракторов или рантайма ловятся регрессионными тестами.

**Реализовано (7.7):**

- `services/studio/src/validation.ts` (браузерно-безопасно): запись детерминированной покадровой трассы реплея `recordGameReplay` (`GameReplayTrace`: `frames[{step, events, snapshot}]`, `events`, `eventSummary`, `finalSnapshot`, FNV-1a `hash`), `computeReplayTraceHash`, `compareReplayTraces` (рекурсивный diff с лимитом, `hashEqual`), `formatGameEvent`/`summarizeGameEvents`, `findExternalUrlReferences`; аудит пака `auditRemakePack(pack, assets, { budgets? })` — отсутствующие/лишние ассеты, ROM-сигнатуры (`SEGA GENESIS`/`MEGA DRIVE`/…), ROM-расширения и `romPath`/`romFile`, внешние URL в JSON/текстовых ассетах, бюджеты `DEFAULT_REMAKE_SIZE_BUDGETS` (`pack.json` 1 МБ, суммарно 8 МБ, ассет 4 МБ), статистика размеров.
- `packages/runtime/src/remake/main.ts`: read-only отладочный мост `window.__remakeDebug` (`getSnapshot`/`getPhase`/`getEvents`/`getStatus`/`getError`/`getFixedSteps`/`getLogicState`/`getAudioState`) для headless-валидации; копит применённые игровые события (`recordedEvents`).
- `tests/helpers/remake-fixture.ts` + `remake-golden.ts`: синтетический Dune-подобный Remake Pack без реальных ROM/ассетов (PNG заглавного экрана/атласа, уровень 40×28 с коллизиями, gameplays с `missile`/`raider`, программа `readInput`, SoundBank, MIDI-заглушка) + golden-метаданные только с хэшами/длинами/сводкой событий.
- `tests/helpers/headless-remake.ts`: аналог Playwright без браузера — Vite собирает реальный IIFE-бандл `packages/runtime/src/remake/main.ts` в память с виртуальным паком, исполняет в `node:vm` с детерминированными DOM/Canvas2D/Image/RAF/fetch-моками (PNG через `pngjs`, программная растеризация `fillRect`/`drawImage`/`putImageData` с трансформациями/flips/alpha, хэш пикселей кадра, опциональный PNG); фиксирует `requests.images`/`requests.fetches`, `warnings`, `pendingFrames`, пошаговый `runUntilTerminal` (снимки, события, скриншоты на сменах фаз).
- `tests/remake-validation.test.ts`: (1) детерминизм/сравнение трасс и hash; (2) аудит пака — ROM-сигнатуры, URL, ROM-поля, пропуски, лишние ассеты, бюджеты; (3) headless-прогон синтетического Dune-среза `?demo=1` до `victory` за 58 fixed-шагов: точное совпадение `traceFrames`/событий/`finalSnapshot` с записанной трассой `GameRuntime`, golden `traceHash`/`eventSummary`/скриншоты фаз `title→menu→level→victory`, отсутствие `fetch`/внешних URL в бандле, data-URL изображения, бюджеты времени загрузки/прогона и размера бандла, мост логики (`53` вызова `readInput`, `returned`) и аудио-события (`music:mainTheme`, `sfx:missionSelect`/`titleCue`), повторный прогон даёт идентичные состояние/события/скриншоты; (4) без `?demo=1` — `boot→title` без сети; (5) дифференциальная сверка `GameLogicBridge`/`RemakeLogicRuntime` и `runM68kEmulator` по маскам ввода (RAM/регистры/записи); (6) опциональный `skipIf`-тест реального `workspace/extracted/dune/remake/pack.json` — аудит/бюджеты, headless-демо до терминальной фазы без сети, детерминизм двух прогонов.
- Документация: `knowledge/browser-remake.md` (раздел 7.7), `AGENTS.md`, `README.md`. Границы: headless-аналог проверяет реальный бандл и Canvas-растеризацию мока, но не настоящий браузерный WebAudio/GPU/шрифты; реальный ROM-тест опционален и скипается без `workspace/extracted`.

#### ~~Этап 7.8: Экспорт, упаковка и документация~~ (реализовано)

**Что делаем:**

- CLI `build-remake <game>`/`export-remake-pack` — генерация `workspace/extracted/<game>/remake/` и статической сборки для публикации; режим локального сервера для предпросмотра; связка с существующим `web`-просмотрщиком (ссылка на ремейк, без смешивания статического просмотрщика и рантайма).
- Документация: `knowledge/browser-remake.md` (формат пака, архитектура рантайма, ограничения, как добавлять игру), обновление `AGENTS.md`/`README.md`; соблюдение правила «извлечённые данные не коммитим».
- Финальная проверка этапа: `npm test`, `npm run typecheck`, `npm run build`, сборка web-рантайма и smoke-тест статической сборки.

**Результат:** одной командой из ROM/конфига получается статический браузерный ремейк-пак и готовая к запуску сборка; документация описывает полный маршрут.

**Реализовано (7.8):**

- `services/builder/src/remake-build.ts`: `buildRemakeWeb` экспортирует пак и собирает самодостаточный каталог `extracted/<game>/remake/web/{index.html, runtime.js, build.json}` — Vite IIFE-бандл со встроенными паком и ассетами (data URL), `buildRemakeIndexHtml`, `collectRemakeBundleAssets`, `bundleRemakeRuntime`; `build.json` (`RemakeWebBuildManifest`, `schemaVersion: 1`: `game/title/pack/packSha256/embedded/assets/index/runtime/warnings`) с SHA-256 и размерами; проверки путей/symlink внутри `extracted`, детерминированный вывод, без ROM/Node/сети.
- CLI: `build-remake [game] [--serve] [--port <port>] [--host <host>]` (`--serve` поднимает локальный `startWebServer` и печатает `Remake preview: <url>/remake/<game>/`) и `export-remake-pack [game]` (алиас `remake` — только пак); npm-скрипты `build-remake`/`export-remake-pack`; `remake` больше не предупреждает об отсутствующем `sounds/sound_bank.json`.
- `services/studio/src/server.ts`/`pages.ts`: маршрут `/remake/<game>/` (и `/remake/<game>/<file>` с белым списком расширений) раздаёт `remake/web/` с отдельной CSP (`script-src 'self'`, `img-src data:`, `media-src data: blob:`, `connect-src data:`), 404 с подсказкой `build-remake`; `/game/<game>/` показывает карточку «Ремейк» со ссылкой или подсказкой, главная — бейджи `remake web`/`remake pack`; статический просмотрщик и рантайм не смешиваются.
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

**Реализовано (8.1):**

- npm workspaces (`packages/*`, `services/*`): `packages/contracts` (`@ai-gen-reverser/contracts` — zod-схемы/типы/`full-report`, Node-хелпер `node/path-guard` как отдельный подпуть), `packages/runtime` (`@ai-gen-reverser/runtime` — браузерный движок, адаптеры игр, `audio-synth`, `m68k-emulator`, `remake-logic`, `remake-validation`), `packages/sdk` (`@ai-gen-reverser/sdk` — каркас SDK v0), `services/extractor` (`@ai-gen-reverser/extractor` — агенты/инструменты/ROM-графика/звук/логика/LLM), `services/studio` (`@ai-gen-reverser/studio` — веб-просмотрщик/основа Studio), `services/builder` (`@ai-gen-reverser/builder` — экспорт Remake Pack и статическая сборка). Корневой `src/index.ts` — CLI-композиция поверх пакетов/сервисов.
- Направленный граф импортов: `contracts ← runtime ← sdk`; `extractor → {contracts, runtime}`; `studio → {contracts, runtime, sdk}`; `builder → {contracts, runtime, sdk, studio}`. `contracts/src/node/**` — единственная зона Node-builtins в contracts; `runtime` и `sdk` браузерно-безопасны (без Node-импортов).
- Сборка: `tsc -b tsconfig.json` (project references; у каждого пакета свой `tsconfig.json`, `dist/` и `exports` `./<file>.js` → `dist/<file>.js`), root `npm run build` собирает пакеты/сервисы и корневой CLI в `dist/index.js`; `npm run typecheck` проверяет исходники всех пакетов/сервисов по `paths` без build; `tests/global-setup.ts` делает общий `tsc -b`.
- Границы зафиксированы тестом `tests/boundaries.test.ts` (`npm run check:boundaries`): манифесты workspace-пакетов, направленный граф внутренних импортов, запрет Node-builtins в браузерных пакетах, запрет относительных импортов за пределы `src` пакета, явные проверки отсутствия импортов Extractor в Runtime/Studio.
- Инфраструктура: тесты и `scripts/build-web.mjs` переведены на новые пути/имена пакетов (Vite-вход `packages/runtime/src/remake/main.ts`, экспортёр `services/builder/dist/remake-export.js`), `Dockerfile` копирует `packages/`, `services/` и `tsconfig.base.json`; `build.json`/Remake Pack формат не менялся.

**Реализовано (8.2):**

- `packages/contracts/src/base-pack.ts` — браузерно-безопасная zod-схема `BasePack` v2 (`schemaVersion: 2`, `game`, `title?`, `contentHash`, вложенный `remake: RemakePack`, ассеты с стабильными ID, `core`, `openLogic`, `markup`, `traces`, `quality`, `warnings`): секции точного ядра (`mode: none|recompiled|interpreter-fallback`, артефакт, функции, память), открытой логики (функции с `functionId`/ассетом/`verifiedAgainstCore`), разметки (`entities/functions/bindings/hooks`), эталонных трасс (`replay/ram/frame/screenshot/audio`, hash, optional asset/script) и паспорта качества (`grade A/B/C/D`, score, metrics, capabilities, checks, gaps, notes). Валидация проверяет перекрёстные ссылки (ядро ↔ функции разметки, открытая логика ↔ `implementation: open`, привязки/хуки ↔ реестр стабильных ID, ассеты `remake` ↔ базовые ассеты, артефакты/трассы ↔ `assets[]`), уникальность ID и путей.
- Стабильные ID: `stableIdSchema` (`<kind>:<value>`, например `rom:0x000EC0`, `scene:title`, `asset:level:...`), `makeStableId`/`parseStableId`/`isStableId`, `normalizeRomAddress`/`makeAddressStableId`, `stableAssetId` (зависит от пути/вида, не от содержимого).
- `packages/contracts/src/content-hash.ts` — чистый браузерно-безопасный SHA-256 + канонический JSON (`canonicalJson`, `computeContentHash`, `computeElementContentHash`, `sha256Hex`); `contentHash` обязателен у Base Pack, ассетов, функций ядра/открытой логики, сущностей/функций/привязок/хуков, трасс и паспорта качества; `sealBasePack` нормализует данные и пересчитывает хеши, `verifyBasePackHashes`/`validateBasePack`/`parseBasePack`/`parseBasePackJson` валидируют подмену.
- `buildBasePackFromRemakePack(remake, options?)` — конвертер текущего Remake Pack в Base Pack v2: стабильные ID/`contentHash` ассетов, разметка и открытая логика из `logic.functions`, базовая оценка паспорта качества (`C`/`D` + проверки наличия сцен/ассетов); явные секции `core/markup/openLogic/traces/quality` можно передать для расширенной разметки. `BasePack` не содержит `romPath`/ROM-байтов; слои Studio/Builder будут ссылаться на стабильные ID, а не на позиции массивов.
- Тесты: `tests/base-pack.test.ts` (SHA-256/канонический JSON, стабильные ID/адреса/ассеты, сборка из синтетического Remake Pack, детерминизм/идемпотентность `sealBasePack`, JSON round-trip, полная разметка/ядро/трассы/паспорт, отклонение подмены хешей, битых ссылок, дубликатов, небезопасных путей и неверных полей). Документация — `AGENTS.md`, `README.md`, `ROADMAP.md`.

**Реализовано (8.3):**

- `packages/contracts/src/project.ts` — браузерно-безопасная zod-схема `Project` (`schemaVersion: 1`, `id`, `name`, `game`, `version` semver, `base` `{ schemaVersion: 2, game, contentHash, title? }`, `provenance`, `layers[]`, `conflictPolicy`, `warnings`, `contentHash`): привязка к конкретной неизменяемой Base Pack, версии проекта/слоёв и происхождение (`source: manual|extractor|llm|import|template|sdk`, `tool`/`toolVersion`/`author`/`createdAt`/`baseContentHash`). ROM-полей/`romPath` в Project нет.
- Слои `assets`, `data`, `bindings`, `hooks`, `overrides`, `patches`, `new` (discriminated union по `kind`): общие `id`, `name`/`description?`, `version`, `enabled`, `order` (внутри kind), `provenance`, `contentHash` + типизированные `changes[]` с `id`/`targetId` (стабильные ID базы, не позиции массивов): `assets` — `replace` (path/kind/mediaType/bytes/sha256/dataBase64) / `remove`; `data` — `set`/`patch`/`delete` с JSON-значением и путём; `bindings` — `set`/`remove` (kind/targetId/sourceId/address); `hooks` — `set` (handler или asset, point/kind/signature) / `remove`; `overrides` — `replace` (code или asset + контракт inputs/outputs/preservesMemory) / `remove`; `patches` — TS/diff/text-патч по цели; `new` — создание элемента (`asset/palette/sprite/level/scene/entity/function/hook/data/mechanic/other`, JSON-definition) с уникальным ID в слое.
- `sealProject`/`validateProject`/`parseProject`/`parseProjectJson`/`verifyProjectHashes` — нормализация defaults, проверка схемы, уникальности ID слоёв/изменений/новых элементов, безопасных путей, соответствия `base.game`/`game`, явных разрешений (существующий слой, совпадение kind, слой реально меняет цель) и contentHash слоёв/верхнего уровня. `createProjectForBase(base, options)` и `checkProjectBase(project, base)` (совместимость игры/`base.contentHash`, сигнал к перебазированию).
- `sortProjectLayers`/`resolveProjectPlan` — детерминированный порядок применения `assets → data → bindings → hooks → overrides → patches → new`, внутри kind по `order`, затем `id`; выключенные слои исключаются. Конфликт обнаруживается между разными активными слоями по `(kind, targetId)` (включая дубли нового ID) и разрешается явным `resolutions` (приоритетнее политики) либо `conflictPolicy.onConflict` (`error` → `unresolved`/`ok:false`, `first-wins`, `last-wins`); несколько изменений одного слоя к одной цели применяются последовательно. План: `layers`, `entries`, `applied`, `skipped` (с `supersededBy`), `conflicts`, `unresolved`.
- Тесты: `tests/project.test.ts` (создание/привязка к Base Pack, все 7 видов слоёв и defaults, идемпотентность/детерминизм seal, подмена хешей, отклонение несовпадения игры/дубликатов/небезопасных путей/неверных полей/битых разрешений и запрет пустых override/hook/asset-замен, сортировка слоёв, план без конфликтов, детекция и политики конфликтов, явное разрешение с priority, области конфликтов, конфликт new-элементов, `checkProjectBase`/перебазирование). Документация — `AGENTS.md`, `README.md`, `ROADMAP.md`.

**Реализовано (8.4):**

- **Extractor — всё про ROM/r2/эмулятор.** `m68k-emulator.ts`, `remake-logic.ts` (`RemakeMemory`/`RemakeLogicRuntime`) и `logic-bridge.ts` (`GameLogicBridge`) перенесены из `packages/runtime` в `services/extractor/src/core/` и экспортируются из `@ai-gen-reverser/extractor`; `EmulatorStateTool` использует локальный эмулятор, без импорта Runtime. Runtime больше не исполняет M68k-логику: `main.ts` не парсит `logic/program.json`, не создаёт `RemakeLogicRuntime`/`GameLogicBridge`, `getLogicState()` возвращает `null`, из статуса убрана строка Logic.
- **Studio — всё про игру и правки.** `packages/runtime/src/games/` (generic/Dune-адаптеры, `DUNE_DEMO_SCRIPT`, `createGameSlice`/`createGameDemoScript`) перенесены в `services/studio/src/games/`; `remake-validation.ts` (запись/сравнение трасс, аудит пака, URL-проверки) — в `services/studio/src/validation.ts`; добавлены `StudioProjectSession`/`createStudioProject`/`openStudioProject` (`project-session.ts`) — неизменяемая deep-freeze Base Pack + слои Project (`addLayer`/`updateLayer`/`removeLayer`/`setConflictPolicy`/`plan`/`rebase`, пересчёт `contentHash`), и собственные типы `StudioManifest`/`StudioManifest*` (`types.ts`) без `romPath`/`romFile`; `server.ts`/`pages.ts` больше не импортируют ROM-типы и не пропускают ROM-поля в `manifest.json`.
- **Runtime — только движок.** В `packages/runtime/src/remake/game-adapter.ts` вынесен контракт `GameAdapterContext`/`RemakeGameModule`; `main.ts` получает адаптер через `virtual:remake-game`. Сборщик (`services/builder/src/remake-build.ts`, `scripts/build-web.mjs`) и headless-хелпер (`tests/helpers/headless-remake.ts`) внедряют адаптеры из Studio на этапе Vite-сборки; `services/builder` зависит от `@ai-gen-reverser/studio`. В Runtime не осталось `core/m68k-emulator.ts`, `core/remake-logic.ts`, `core/remake-validation.ts`, `remake/logic-bridge.ts` и `games/`.
- **Границы и тесты.** `tests/boundaries.test.ts` дополнительно проверяет владение файлами (эмулятор/логика — Extractor, адаптеры/валидация/ProjectSession — Studio, отсутствие их в Runtime), внедрение `virtual:remake-game`, отсутствие `romPath`/`romFile`-полей в Studio и зависимость builder → studio. `tests/separation.test.ts` покрывает `StudioProjectSession` (неизменяемость базы, добавление/обновление/удаление слоёв, конфликты/политики, serialize/open, rebase). Импорты существующих тестов переведены на новые владельцы модулей; headless-тест 7.7 проверяет, что Runtime не исполняет M68k-логику (`Logic:` отсутствует, `getLogicState() === null`), при этом трасса/скриншоты/детерминизм демо сохранены.
- Документация — `AGENTS.md`, `README.md`, `ROADMAP.md`, `knowledge/emulator.md`, `knowledge/browser-remake.md`.

**Реализовано (8.5):**

- **Сборка «Base + Project».** `services/builder/src/remake-assemble.ts` (`assembleRemakePack`) применяет слои Project к неизменяемой Base Pack и возвращает итоговый Remake Pack + байты ассетов: проверка совместимости проекта и `resolveProjectPlan` (неразрешённые конфликты — `RemakeAssemblyError`), канонический порядок `assets → data → bindings → hooks → overrides → patches → new`. `assets` — замена/удаление по стабильному ID (новое содержимое `dataBase64` или метаданные/новый путь с обновлением ссылок; удаление ссылаемого ассета запрещено); `data` — `set/patch/delete` по JSON-ассетам (включая `gameplay.json`), сущностям/таблицам gameplay, сценам/уровням/спрайтам/палитрам/аудио/функциям; `overrides` — замена реализации функции (код или ассет, контракт в описании); `patches` — замена TS/text или unified diff по функции/ассету; `new` — новые ассеты/сцены/палитры/спрайты/уровни/функции; `bindings`/`hooks` применяются к разметке и попадают в отчёт сборки (для будущего SDK/Runtime).
- **Первый Base Pack — текущий Dune-пак.** `exportRemakePack` (`remake`/`export-remake-pack`) собирает Base Pack v2 из извлечённого Remake Pack (`buildBasePackFromRemakePack`) и пишет `remake/base/base.json` + базовые ассеты отдельно в `remake/base/assets/...` (база не перезаписывается правками), затем применяет Project — явный (`project`/`projectPath`, CLI `--project <path>`), либо дефолтный `remake/project.json` (создаётся при первом экспорте, при изменении базы автоматически перебазируется с сохранением слоёв; явный несовместимый проект отклоняется) — и пишет итоговый `remake/pack.json` + `remake/assets/...`. `StudioProjectSession`/`rebaseProjectToBase` переиспользуются для перебазирования.
- **build-remake.** `buildRemakeWeb` использует результат сборки «Base + Project», пробрасывает `project`/`projectPath`; `build.json` дополнен секциями `base { file, contentHash, sha256 }` и `project { contentHash, sha256?, source?, layers, appliedChanges, skippedChanges }`; CLI печатает `Base pack:` и поддерживает `--project`.
- **Тесты.** `tests/base-project-assembly.test.ts` (идентичная сборка без проекта, `assets.replace`, `data` по gameplay и scene, overrides/patches/new, конфликты/политики/несовместимость базы), `tests/base-project-export.test.ts` (экспорт `base/base.json` + `project.json` + итоговый pack, правка через Studio, неизменяемость базы, `projectPath`, автоперебазирование при переизвлечении). Документация — `AGENTS.md`, `README.md`, `ROADMAP.md`, `knowledge/browser-remake.md`.

**Реализовано (8.6):**

- **SDK v0.** `packages/contracts/src/mods.ts` — браузерно-безопасный белый список точек хуков `MOD_HOOK_REGISTRY`/`MOD_HOOK_POINTS` (`input:before`, `frame:before`, `frame:after`, `entity:spawn`, `entity:damage:before/after`, `entity:defeated`, `phase:enter`; допустимые виды `before`/`after`, `replace` зарезервирован и запрещён) и схемы `remakeModHookSchema`/`remakeModsSchema` (`handler` или `asset`); `RemakePack` получил необязательную секцию `mods?: { hooks, warnings }` (уникальные id, `asset` в `assets[]`). `packages/sdk/src/mod-host.ts` — `createModHost({ pack, assets?, handlers? })`/`RemakeModHost`: чтение сущностей замороженными снимками (`entities.all/get/player/byFaction/count`), подписка на события (`events.on(type|"*")`, изоляция ошибок слушателей), доступ к ассетам (`assets.list/has/info/resolve`), безопасная регистрация хуков `registerHook`/`validateModHookRegistration` (белый список, дубли reject, `before`/`after` только для разрешённых точек, не-функции/невалидные id/`targetId` отклоняются, регистрация во время dispatch запрещена, ошибки обработчика отключают только его, порядок детерминирован) и автозагрузка `pack.mods.hooks` с предупреждениями на неподдерживаемые/без обработчика.
- **Runtime.** `packages/runtime/src/remake/game-hooks.ts` — типы снимков/payload'ов/`GameHookDispatcher`; `GameRuntime` принимает `{ hooks }`, отдаёт `hookSnapshot()`, вызывает точки в объявленных местах (`input:before` до edge-детекции, `frame:before`/`frame:after` вокруг симуляции, `entity:spawn`, `entity:damage:before/after`, `entity:defeated`, `phase:enter`) с управляемыми мутациями (`setInputMask`, `updateEntity` с валидацией полей/статов/границ, `setVariable`, `setAmount`) и доставляет события через `emitEvents`. `main.ts` создаёт хост через `virtual:remake-mods`, передаёт его `GameRuntime`, `bindRuntime(game)`, выводит предупреждения и отдаёт `__remakeDebug.getModsState()`.
- **Сборка хуков.** `assembleRemakePack` переносит применённые hooks (Base Pack + Project) в `pack.mods.hooks`; `services/builder/src/remake-mods-bundle.ts` — Vite-плагин `createRemakeModsVitePlugin`: генерирует `virtual:remake-mods` (импорт `createModHost` из SDK) и компилирует каждый `handler`/`asset` в `virtual:remake-hook-<n>` (TS-модули бандла; без eval — совместимо с CSP `script-src 'self'`), `normalizeRemakeHookSource` поддерживает `export`, голую функцию/стрелку и скрипт с одноимённой функцией. Плагин подключён в `buildRemakeWeb` (`remake-build.ts`), `scripts/build-web.mjs` и `tests/helpers/headless-remake.ts`.
- **Тесты и T1.** `tests/sdk-v0.test.ts`: API сущностей/событий/ассетов, валидация и изоляция хуков, все точки хуков, автозагрузка `pack.mods` с предупреждениями, детерминизм; Base Pack + Project со слоями `assets` (замена заглавного PNG), `data` (статы gameplay) и `hooks` (`frame:before`) → headless-прогон `?demo=1`: неизменённое (база/отключённый слой) совпадает с эталонной трассой/скриншотами, а слои меняют трассу/события/скриншот; `modsState` показывает вызовы хука без ошибок, повторный прогон идентичен, сети нет. Документация — `AGENTS.md`, `README.md`, `ROADMAP.md`, `knowledge/browser-remake.md`.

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

**Реализовано (9.1):**

- **Зафиксированный dev-эталон.** `services/extractor/src/oracle/oracle-spec.ts` — `ORACLE_SPEC` (Genesis Plus GX v1.7.4 `162c343`, libretro API 1; пакет `romdev-core-gpgx@0.15.3` с integrity/shasum и SHA-256 wasm/glue; upstream commit; некоммерческая лицензия `LicenseRef-Genesis-Plus-GX-NonCommercial`, `devOnly: true`, `includedInProduct: false`), `OraclePinError`/`OracleError`/`OracleUnavailableError` и проверки пина. `oracle-input.ts` — zod-скрипт ввода RetroPad по кадрам (`parseOracleInputScript`, `buttonsToMask`, `buildOracleInputMaskTable`). `headless-oracle.ts` — `runOracle`/`isOracleAvailable`/`getOracleInstallationStatus`/`convertOracleFrameToRgba`: прямой вызов libretro API из Node через Emscripten WASM (ROM в MEMFS, environment-команды, RGB565/XRGB8888/0RGB1555 → RGBA8, SHA-256 кадров/аудио/памяти, PNG через `pngjs`, WAV через `encodeWavPcm16` runtime, снимки RAM/VRAM/`retro_serialize` state, инъекция ввода; без браузера/FFI/сети, каждый запуск изолирован и детерминирован).
- **CLI `oracle`** (`oracle --status`; `oracle <rom> [frames] [--capture a,b] [--snapshot a,b] [--memory] [--wav] [--output path] [--input file]`): статус/пин/лицензия, сводка прогона, JSON-трасса только в `workspace/extracted/`, ROM/`--input` только из `workspace/`.
- **Установка и границы.** `npm run oracle:install` (`scripts/fetch-oracle.mjs` = `npm run build` + загрузка зафиксированного tarball `romdev-core-gpgx@0.15.3`, проверка SHA-512 integrity/SHA-1 shasum, безопасная распаковка `package/...` без traversal/symlink, проверка версии/wasm/glue SHA-256) кладёт внешний dev-пакет в gitignored `workspace/oracle/romdev-core-gpgx` и пишет `workspace/oracle/ORACLE-NOTICE.txt`; альтернатива — `ORACLE_PACKAGE_PATH`. Пакет **не** входит в `package.json`/`package-lock.json`/`Dockerfile`/продукт; `.gitignore` игнорирует `workspace/oracle/`, `workspace/reference/`, `workspace/traces/`; `tests/boundaries.test.ts` проверяет отсутствие пакета в зависимостях/локе и отсутствие импортов оракула вне Extractor; оракул не входит в Remake Pack/Base Pack/браузерную сборку; ROM/кадры/трассы не коммитятся, реальный Dune-прогон только локально (`skipIf`), в CI — синтетические фикстуры (без установленного оракула интеграционные тесты скипаются).
- **Тесты и документация.** `tests/oracle.test.ts` (спецификация/пин, ввод/маска, конвертация пикселей, установленный пакет, детерминизм, PNG/WAV, снимки RAM/VRAM/state с base64 и без, влияние ввода на RAM, валидация параметров, CLI `--status`/запуск/ошибки, локальный `skipIf`-прогон Dune на 64 кадра); `knowledge/oracle.md`, `AGENTS.md`, `README.md`.

**Реализовано (9.2):**

- **Полный MC68000.** `services/extractor/src/core/m68k-emulator.ts`: `exceptionMode: "halt" | "vector"` (`halt` по умолчанию сохраняет прежнюю остановку на TRAP/ILLEGAL/DIV0 для анализа функций), банки `ssp`/`usp`, привилегированный режим и `reset()`/`writeSr`, `stopped`, защёлка прерываний `pendingInterrupt`/`setInterrupt`/`clearInterrupt`, `fatalHalt`, журнал `exceptions`, `traceEnabled` только для адаптеров стандартных наборов. В `vector`-режиме поддержаны все инструкции MC68000 (включая `CHK.W`, `BTST` с immediate, 32-битные An/PC при 24-битной шине), точные флаги (`DIVU`/`DIVS`, `ABCD`/`SBCD`/`NBCD`, `CHK`, сдвиги/вращения, `ADDX/SUBX`, `MOVEM`/`LINK`/`UNLK`), 6-байтный кадр исключений, 14-байтный кадр address error (PC, SR, IR, fault address, SSW), двойная ошибка → halt, приоритет address error над trace, привилегии (`MOVE to SR`, `ORI/ANDI/EORI to SR`, `RESET`, `STOP`, `RTE`, `MOVE USP`), пользовательский `MOVE from SR`, trace (вектор 9), автовекторы прерываний 24+level с маской SR и немаскируемым level 7, `STOP` с пробуждением, `RTE`/`RTR` и возврат S/U-стека. PC на кадре: адрес инструкции для ILLEGAL/LINE-A/F/privilege, следующая инструкция для TRAP/TRAPV/CHK/DIV0/trace/address error.
- **API.** `runM68kEmulator` принимает `exceptionMode` и `interrupts: [{ level, atStep? | atFrame? }]`, результат дополнен `registers.ssp` и `exceptions[]`; `EmulatorStateTool`/`emulate_m68k` принимает `exceptionMode`, `interrupts`, `registers.ssp`, отдаёт `exceptions`/`ssp`. Старые вызовы без опций работают как прежде. Циклы остаются приближённой детерминированной оценкой (не тактовая точность).
- **Стандартный набор.** `tests/helpers/m68000-suite.ts` — декодер `.json.bin` SingleStepTests/m68000 v1 (MIT, генерация MAME 68000); `tests/m68k-standard-suite.test.ts` — прогон всех скачанных файлов (скипается без векторов; векторы с фактическим address error пропускаются и покрыты синтетикой), `scripts/fetch-m68000-vectors.mjs` / `npm run fetch:m68000-tests` — загрузка по пину коммита `64b2531…` в gitignored `workspace/test-suites/m68000/v1` (`M68000_SUITE_PATH`). Локально пройдено 127 файлов без расхождений (кроме пропущенных address-error и PC-конвенции STOP): `CHK`, `DIVS`, `ABCD`, `RTE`, `MOVEM`, `JMP/JSR/LEA/PEA`, сдвиги и др.
- **Синтетика и документация.** `tests/m68k-cpu-full.test.ts` (векторы исключений, CHK, привилегии/банки, RTE, прерывания/маска/level 7, STOP, trace, address error/double fault, reset, планировщик прерываний), дополнения в `tests/emulator-state-tool.test.ts`, `tests/m68k-emulator.test.ts` (исправлены ABCD/SBCD/ADDX под правильные поля опкодов); `knowledge/emulator.md`, `AGENTS.md`, `README.md`.
- **Ограничения 9.2:** только MC68000 (нет 68010/68020: `CHK.L`, scale/full extension, VBR, format-кадров, MMU/FPU); внешний bus error не моделируется; VDP/Z80/YM — шаги 9.3+; SSW/PC 14-байтного кадра address error могут отличаться от микрокодовых деталей MAME (проверяются отдельными тестами, стандартный раннер такие векторы пропускает).

**Реализовано (9.3):**

- **VDP-ядро.** `services/extractor/src/core/vdp.ts` — браузерно-безопасный детерминированный `GenesisVdp` + `renderVdpFrame`: регистры 0..23, VRAM 64 КБ (big-endian слова), CRAM 64×9 бит (`packCramWord`/`unpackCramWord`), VSRAM 40 слов, автоинкремент `reg15`, control/status/HV-порты, коды доступа VRAM/CRAM/VSRAM (read/write, 8-bit read), Mode 5-условие второго слова control-порта, зеркала регистров 24..31; статус (PAL, DMA busy/fill pending, HBlank/VBlank, SOVR/SCOL, VInt) с очисткой чтением. DMA: 68k→VRAM/CRAM/VSRAM через шину (128-КБ окно источника, длина 0→0x10000, обновление `reg21:22` и обнуление длины), VRAM/CRAM/VSRAM fill (по записи data-порта; VRAM — старший байт слова), VRAM copy (побайтово), синхронное выполнение, `vdp.dma` статистика.
- **Тайминг/прерывания.** `advance(deltaCycles)` с общими границами кадров (NTSC 262 / PAL 313 строк, `cyclesPerFrame` по умолчанию 127856), H/V-счётчики с NV/overflow-заворотом (NTSC/PAL, V30), приближённый HBlank-тайминг; VBlank на строке 224/240 (флаг bit7, активность bit3, IRQ уровня 6 при `reg1 & 0x20`), HBlank-счётчик `reg10` (IRQ уровня 4 при `reg0 & 0x10`), `acknowledgeInterrupt(level)` и автовыставление/подтверждение в `runM68kEmulator` (`vector`-режим) по доставленным исключениям.
- **Растеризация.** `renderFrame()` → `VdpRenderedFrame` (RGBA8, 320/256×224/240): backdrop `reg7`, плоскости A/B (размеры 32/64/128, H/V-scroll, per-line HScroll с масками `reg11 & 3` = 0/1/2/3, 2-cell VScroll `reg11 & 4`, палитровые линии, flips, приоритет), окно (split X/Y, полная строка/полоса, L-форма), left-column blanking, спрайты SAT (9-бит X/Y, размеры 1..4×1..4, column-major, flips, палитра, приоритет, связная цепочка, порядок front-to-back, маска X=0, лимиты 20/16 спрайтов и 320/256 пикселей, overflow/collision), shadow/highlight (`reg12 & 8`: затемнение/подсветка, спец-цвета палитры 3 — 14/15, цвет 14 обычных палитр), шкала 4-bit→RGB8 (`vdpColorToRgb`).
- **Интеграция и CLI.** `GenesisMemory` маршрутизирует `0xC00000..0xC0001F` (word/long/byte, сохраняя I/O-лог), DMA читает ROM/RAM через `dmaRead16`; `runM68kEmulator`/`EmulatorStateTool`/`emulate_m68k`: `vdpRegion`, `captureVdpFrames` → `vdpFrames[]` (RGBA base64), `includeVdpMemory` → `vdpMemory` (VRAM/CRAM/VSRAM base64), всегда `vdp` (`VdpStateSummary`). CLI `render-vdp <rom> [frames] [output-path] [--region ntsc|pal]` рендерит PNG кадра в `workspace/extracted/`.
- **Тесты/документация.** `tests/vdp.test.ts` (26 тестов: порты/память/счётчики, VBlank/HInt, DMA transfer/fill/copy/window/enable, рендер плоскостей/скролла/окна/спрайтов/S-H/blanking, детерминизм, интеграция `GenesisMemory` и ROM с обработчиками VBlank/HInt/STOP в `vector`-режиме); `knowledge/emulator.md` (раздел 9.3), `knowledge/vdp-registers.md`, `AGENTS.md`, `README.md`.
- **Ограничения 9.3:** Z80/YM2612/PSG — этап 9.4; такты CPU/HV-тайминг и DMA-занятость приближённые (без FIFO/HBlank-window/interlace/448 строк); формат кадра — активная область без overscan; локальная сверка с оракулом на Dune (кадр 119): VRAM совпал побайтно (word-swap layout), маска кадра — 100%, отличия цветов — шкала 4-bit→RGB565 и шаг палитровой анимации из-за тайминга CPU.

**Реализовано (9.4):**

- **Z80.** `services/extractor/src/core/z80.ts` — детерминированный `Z80Cpu`/`Z80Bus`: документированные инструкции, CB/ED/DD/FD/DDCB/FDCB, 8/16-битная арифметика и флаги, DAA, строковые LDIR/CPDR/INIR/OTIR, I/O, прерывания IM0/1/2 (NMI, EI-задержка, RETI/RETN восстанавливает IFF1 из IFF2), HALT; неизвестные опкоды учитываются в `unsupportedOpcodes`. Такты Z80 ~0.4667 от M68k.
- **YM2612 / SN76489 / DAC.** `ym2612.ts` — регистровая sample-based модель 6 FM-каналов × 4 оператора (маппинг групп регистров S1/S3/S2/S4 → OP1..OP4, 8 алгоритмов, feedback, TL, ADSR-EG, LFO FMS/AMS, панорама, DAC 0x2A/0x2B на канале 6, таймеры A/B, статус); `sn76489.ts` — SN76489 PSG (3 тона + шум/LFSR, 10-битные делители, 4-битный аттенюатор, 15 = тишина); `genesis-sound.ts` — `GenesisSound`: Z80 RAM 8 КБ, банковое ROM-окно с зеркалированием, handshake 68k↔Z80 (`A11100` bus request, `A11200` reset, `A00000` RAM/bank/`A04000..3` доступны 68k только при `busGranted = busRequested && !z80Reset`, PSG `C00011` всегда), memory-mapped (`0x4000..3`, `0x7F11`) и I/O доступ Z80, VDP VBlank/HInt → Z80 INT, захват stereo PCM 44.1 кГц с AC high-pass фильтром (~14 Гц).
- **Интеграция и CLI.** `GenesisMemory` маршрутизирует звуковые адреса 68k и VDP IRQ → Z80; `runM68kEmulator`/`EmulatorStateTool`/`emulate_m68k`: `captureAudio`, `audioSampleRate` (1000..192000), `includeSoundMemory`; результат содержит `sound` (`SoundStateSummary`: Z80/YM/PSG/audio), `audio` (PCM base64 при захвате), `soundMemory` (Z80 RAM base64); CLI `render-audio <rom> [frames] [output-path] [--region ntsc|pal] [--sample-rate hz]` пишет WAV в `workspace/extracted/` и печатает сводку.
- **Тесты/документация.** `tests/sound-hardware.test.ts` (16 тестов): Z80 инструкции/флаги/блоковые операции/прерывания и IFF1/IFF2, DD/FD 66/6E/74/75 и DDCB с r≠6, YM2612 тон/clockHz/панорама/TL/key-off/частичный key-on/DAC/таймеры A/B, PSG тон/аттенюатор/шум и его делители, handshake/банк/порты/PSG-VDP word-стык/детерминизм PCM, `runM68kEmulator` с синтетическим ROM, `EmulatorStateTool`, CLI `render-audio`; `skipIf(!oracle)` сверка PCM с Genesis Plus GX: PSG (прямая запись 68k), Z80 handshake + memory-mapped PSG, DAC YM2612 (ступень/амплитуда/форма AC-спада после выравнивания). Документация — `knowledge/emulator.md` (раздел 9.4), `knowledge/oracle.md`, `AGENTS.md`, `README.md`.
- **Ограничения 9.4:** YM2612/PSG — детерминированная sample-based модель, не такт-в-такт кремний (SSG-EG/CH3 special mode/CSM не разворачиваются, LFO/огибающие упрощены); таймеры YM2612 моделируются от `clockHz` (A: clock/72, B: clock/1152), делители шума PSG — clock/512, /1024, /2048 и тон канала 2 для rate 3; тайминги CPU/Z80 и задержка эталонного аудиовыхода (≈655 сэмплов) не совпадают побитово; синтез PCM выполняется только при `captureAudio=true` (иначе ведётся счётчик сэмплов); сверка PCM — по форме/амплитуде/частоте/выравниванию; полный дифференциальный звуковой стенд — этап 9.6.

**Реализовано (9.5):**

- **Формат HardwareTrace.** `services/extractor/src/core/hardware-trace.ts` — zod-схема (`schemaVersion: 1`, `format: "hardware-trace"`) и типы: `source` (engine/role/version + `oracle`-пин), `rom { size, sha256 }`, `config`, `input` (`genesis-controller-bytes`/`retropad-buttons`, строго возрастающие изменения), `vdpDeltas` (изменённые регистры/видеорежим, приращения DMA/прерываний, VRAM-дифф диапазонами `offset/length/dataBase64?` с `changedBytes/sha256/rangesTruncated`, CRAM/VSRAM-слова), `soundDeltas` (изменённые поля bus/Z80/YM2612/PSG + `audio`-чанк кадра `pcmFrames/pcmBytes/pcmSha256`), `ramSnapshots` (`label/frame/step/pc/size/sha256/ramBase64?`, проверка base64↔sha256), `codeCoverage` (`available/totalInstructions/uniqueAddresses/truncated/entries[{address,hits}]`), `warnings`; `validateHardwareTrace`/`parseHardwareTrace`/`parseHardwareTraceJson`/`stringifyHardwareTrace`, `HardwareTraceValidationError`, `diffByteArrays`, `buildHardwareTrace`, `unavailableCodeCoverage`.
- **Коллектор и эмулятор.** `HardwareTraceCollector` снимает baseline frame 0, дельты на границах кадров и финальный частичный кадр; `runM68kEmulator` принимает `hardwareTrace?: boolean | HardwareTraceOptions` (`ramSnapshots`, `includeRamData` default true, `includeVdpDeltaData` default false, `maxCoverageAddresses` 100000, `maxVdpDeltaRanges` 256); при включении форсируется захват PCM для покадровых `pcmSha256` (поле результата `audio` по-прежнему только по `captureAudio`), добавлен `GenesisSound.getCapturedPcmSlice`; по умолчанию RAM-снимки `initial`/`final`, усечения дают warnings. `EmulatorStateTool`/`emulate_m68k` принимает `hardwareTrace: true`; CLI `hardware-trace <rom> [frames] [output-path] [--region ntsc|pal] [--steps n] [--snapshot a,b] [--vdp-data] [--no-ram-data]` пишет JSON только в `workspace/extracted/`.
- **Оракул.** `runOracle` принимает `captureHardwareTrace?: boolean | { ramSnapshotFrames?, includeRamData?, includeVdpDeltaData?, maxVdpDeltaRanges? }`: VRAM-дельты (без регистров VDP/CRAM/VSRAM), покадровые PCM-чанки, ввод RetroPad, RAM-снимки, `codeCoverage.available=false`; CLI `oracle --trace`; трасса детерминирована и валидна той же схемой.
- **Тесты/документация.** `tests/hardware-trace.test.ts` (валидация/негативы/round-trip, `diffByteArrays`, интеграция с эмулятором включая реконструкцию VRAM из дельт и детерминизм, опции усечения, `EmulatorStateTool`, CLI `hardware-trace`, `skipIf`-интеграция с оракулом); документация — `knowledge/hardware-trace.md`, `knowledge/oracle.md`, `AGENTS.md`, `README.md`.
- **Ограничения 9.5:** дельты снимаются на границах кадров/в конце прогона (не такт-точный лог шины); реконструкция VRAM по диапазонам требует `includeVdpDeltaData=true` без усечения; оракул не отдаёт регистры VDP/CRAM/VSRAM, состояние Z80/YM/PSG и покрытие кода; `HardwareTrace` — dev/диагностический артефакт Extractor (в продукт/Remake Pack/Base Pack не входит); дифференциальный стенд — этап 9.6.

**Реализовано (9.6):**

- **Дифференциальный стенд и отчёт.** `services/extractor/src/oracle/differential-bench.ts` — `runDifferentialBench(options, deps?)`: прогоняет один ROM/ввод через `runOracle` (с кэшем) и `runM68kEmulator` (`exceptionMode: "vector"`, `maxFrames: frames`, `captureVdpFrames[0..N-1]`, `snapshots` на `oracleFrame+1`, `captureAudio: true`, `hardwareTrace` без данных для покадровых PCM-хешей) и возвращает версионируемый `DifferentialBenchReport` (`schemaVersion: 1`, `format: "differential-bench"`, zod-схема/`validateDifferentialReport`/`parseDifferentialReport*`): `oracle`/`rom`/`config`/`emulator`, `frames { requested, compared, matched, firstDivergence, entries[{ frame, match, oracle/emulator: { width, height, sha256 } | null }] }`, `ram { snapshots[{ frame, status: "compared"|"missing-emulator", oracle: { size, sha256 }, emulator: { size, sha256 } | null, sizeMatch, differingBytes, firstDifference, ranges[{offset,length}], rangesTruncated }], firstDivergentFrame, totalDifferingBytes }`, `audio { oracle/emulator { sampleRate, channels, frames, bytes, sha256 }, equal, firstDivergingFrame, frames[{ frame, match, oracle/emulator { pcmFrames, pcmBytes, pcmSha256 | null } }], pcm { comparedFrames, differingSampleFrames, firstDifferingSample, maxAbsDelta, meanAbsDelta, rmsOracle/rmsEmulator/rmsDelta, peakOracle/peakEmulator, alignment { maxLagSamples, bestLagSamples, correlation, windowStartSample, windowFrames, aligned* } } }`, `cache { enabled, hit, written, key, file? }`, `warnings`; `superRefine` проверяет кросс-полевые инварианты (`frames.requested/compared/matched/firstDivergence`, порядок `frame`, соответствие RAM-снимков `config.snapshotFrames`, `ram.firstDivergentFrame`/`totalDifferingBytes`, `audio.firstDivergingFrame`/`equal`, `cache.hit`/`written`/`enabled`/`file`). Чистые функции: `compareFrameDigests`, `diffRamBytes` (диапазоны/усечение/разная длина), `diffAudioPcm` (покадровые метрики + детерминированный поиск лучшего лага в ±`maxLagSamples` по окну до `alignmentWindowFrames`); RAM сравнивается напрямую (порядок libretro-ядра совпал с эмулятором на Dune), звук — по общему PCM, покадровым SHA-256-чанкам и выровненным метрикам (задержка оракула выражается `bestLagSamples > 0`). `maxSteps` по умолчанию `min(50_000_000, max(1_000_000, frames * 200_000))`, верхняя граница `MAX_DIFFERENTIAL_STEPS = 50_000_000`; `source.version` — `DIFFERENTIAL_BENCH_SOURCE_VERSION`.
- **Локальный кэш эталонных трасс (не в git).** `workspace/traces/oracle-cache/<sha256>.json` (`.gitignore` уже игнорирует `workspace/traces/`; `cacheDir`/`--cache-dir` только внутри `workspace/traces/` — относительный путь от корня workspace (`traces/...`) или cwd (`workspace/traces/...`), лексическая и realpath-проверка symlink каталога `resolveOracleCacheDir` и файла `resolveOracleCacheFile`; `cacheDir` валидируется и при `useCache:false`): формат `oracle-trace-cache` (`schemaVersion: 1`, zod `.strict()`): `cacheKey`, `request { romSha256, frames, input, snapshotFrames }`, `result { oracle, rom { size, sha256 }, frames.digests, snapshots с base64, audio { sampleRate, channels: 2, frames, bytes, sha256, pcmBase64 }, soundFrames[{ frame, pcmFrames, pcmBytes, pcmSha256? }] }`; ключ — SHA-256 канонического JSON с пином `ORACLE_SPEC` (ROM/кадры/нормализованный ввод/снимки); валидация длин/сортировки/base64↔size↔SHA-256 RAM и PCM, пересчёт `cacheKey`, совпадение `result.oracle` с пином `ORACLE_SPEC`, атомарная запись tmp+rename; битый/несовпавший файл даёт warning, перезапуск оракула и перезапись; `--no-cache` отключает чтение/запись. `oracleResultToTraceData` проверяет WAV-заголовок/PCM SHA-256 и извлекает компактную трассу из `OracleRunResult` (`includeMemoryData`, `includeAudioWav`, `captureHardwareTrace` без RAM/VRAM-данных); покрыт синтетическими тестами успешного пути и негативов.
- **Ввод и выравнивание.** RetroPad-скрипт маппится в активный-low байт 3-кнопочного контроллера `0x7f` (сбрасываются биты U/D/L/R/B/A — `retropadMaskToGenesisControllerByte`); `start/select/x/y/l/r` не представимы и дают warning (`collectUnsupportedInputButtons`). Снимок RAM оракула на кадре `f` сопоставляется с эмулятором на `atFrame = f + 1` (статусы `compared`/`missing-emulator`); baseline-запись `soundDeltas` frame 0 пропускается, последующие записи нумеруются как логические кадры, нулевой промежуточный чанк сохраняет позицию как `null`. Видео-кадры сравниваются по индексам как есть.
- **CLI `diff-bench`** (`src/index.ts`, `package.json`): `diff-bench <rom> [frames] [--input file] [--snapshot a,b] [--region ntsc|pal] [--no-cache] [--cache-dir path] [--max-steps n] [--output path]`; frames 1..600, `--max-steps` 1..50000000; ROM/`--input` только из `workspace/`, `--output` только в `workspace/extracted/` (`.json`), `--cache-dir` только в `workspace/traces/`; печатает сводку (первый расходящийся кадр, RAM-diff, PCM/звуковой diff, состояние кэша, предупреждения), код 0 даже при расхождениях, 1 — при ошибке/недоступном оракуле; без ROM выводит Usage `diff-bench` до общего guard и не вызывает `setRomPath(undefined)`.
- **Тесты и документация.** `tests/differential-bench.test.ts` (20 тестов): чистые сравнения кадров/RAM/PCM/выравнивания (включая отрицательный лаг, тихий/нулевой поток), `oracleResultToTraceData` (конвертация и негативы), маппинг ввода, ключ/валидация/round-trip/негативы кэша (включая пин `result.oracle`), `resolveOracleCacheDir`, `runDifferentialBench` с внедрёнными зависимостями (полный отчёт, схема/кросс-полевые инварианты/негативы, miss→hit→битый→повтор, `useCache:false`, symlink файла кэша, нулевой промежуточный PCM-чанк, `missing-emulator`, `inputFrames`, ошибки опций включая `maxSteps > 50_000_000`), реальный Dune `skipIf(!duneAvailable)` (6 кадров: первый расход кадра 0 256×192 vs 320×224, 5 совпавших, 3 RAM-снимка, 6 аудио-чанков, кэш-hit, идентичность данных и `useCache:false`), CLI с реальным оракулом на синтетическом ROM (`--no-cache`, `--cache-dir traces/custom` miss→hit, отчёт), CLI-валидация без оракула; `tests/boundaries.test.ts` включает `oracle/differential-bench.ts`. Документация — `knowledge/differential-bench.md`, `AGENTS.md`, `README.md`, `ROADMAP.md`.
- **Ограничения 9.6:** стенд диагностический (не pass/fail, порог для корпуса — 9.7); RAM-diff только по запрошенным снимкам work RAM (VRAM/CRAM/VSRAM — в `HardwareTrace` 9.5); PCM-модель эмулятора приближённая, побитового совпадения и музыкальной эквивалентности не гарантируется (на локальном Dune 120 кадров PCM эмулятора пока тише оракула — диагностируемый разрыв); выравнивание ограничено окном ±`maxLagSamples` и окном сопоставления; ввод эмулятора — только 3-кнопочный байт без TH/6-кнопочного режима; кэш — локальный dev-артефакт в `workspace/traces/`, в продукт/Remake Pack/Base Pack не входит.

**Реализовано (9.7):**

- **Модуль корпуса.** `services/extractor/src/oracle/corpus.ts` (экспорт из `oracle/corpus.js` и Extractor): отчёт `rom-corpus` v1 (`schemaVersion:1`, `format:"rom-corpus"`, `source`, `config { defaultFrames, region, oracleComparison, thresholds, artifactsDirectory }`, `summary { total, byKind, started, menu, gameplay, failed, oracleCompared, oracleFramesMatched, oracleAudioEqual }`, `entries[]`, `warnings`), zod-схема и `validateCorpusReport`/`parseCorpusReport*` (`CorpusReportValidationError`) с кросс-инвариантами (монотонность стадий/`highest`, `failure` ↔ `emulator`, порядок кадров, совпадение `summary` с записями, уникальные id), `computeCorpusReportHash`. Чистая классификация `classifyCorpusRun`: `starts` (шаг/кадр без фатальной остановки), `menu` (стабильный видимый экран или смена кадра после ввода), `gameplay` (устойчивая динамика кадров после меню в окне события ввода), `failure.category` (`read-error|emulator-error|fatal-stop|step-limit|no-display|no-menu|no-gameplay`). `starts/menu/gameplay` считаются накопленно (монотонно).
- **Синтетика, manifest, прогон.** `buildSyntheticCorpusEntries` — 4 детерминированных 64-КБ ROM (`boot-only`, `menu-only`, `menu-gameplay` с чтением порта байтом `move.b $A10003.l`, `fatal-stop`); `validateCorpusManifest`/`parseCorpusManifest` (`CorpusManifestValidationError`), `corpusEntryFromManifest`. `runCorpus(options, deps?)`: эмулятор в `exceptionMode:"vector"`, `captureVdpFrames` всех кадров, маппинг RetroPad→3-кнопочный байт, опциональный `runDifferentialBench` (сводка `oracle` + warning при отсутствии/ошибке), инъекция `runEmulator`/`runDifferentialBench`/`runOracle`/`isOracleAvailable`; ошибки чтения/эмулятора не роняют корпус. Артефакты (`artifacts { dir, label?, trace?, oracle? }`): PNG кадров-вех (starts/menu/gameplay/last), `emulator-trace.json` (`HardwareTrace`), `differential-bench.json`, опционально эталонные `oracle-frame-*.png`/`oracle-trace.json` отдельным запуском `runOracle`; файлы только внутри каталога записи, в отчёте — `<label>/<id>/<file>`.
- **CLI `corpus`** (`src/index.ts`, `package.json`): `corpus [--frames n] [--region ntsc|pal] [--no-synthetic] [--include-local] [--rom path] [--manifest file] [--oracle] [--no-cache] [--cache-dir path] [--output path] [--artifacts dir] [--trace] [--oracle-frames]`; синтетика по умолчанию, `--include-local` сканирует `workspace/roms/**/*.{gen,bin,md,smd}`, `--rom`/`--manifest` только внутри workspace (путь от workspace или cwd), `--output`/`--artifacts` только в `workspace/extracted/`, `--oracle` требует установленного оракула; печатает сводку по видам/стадиям/оракулу/записям, код 0 при любых стадиях, 1 — ошибки опций/путей/оракула.
- **Тесты и границы.** `tests/corpus.test.ts` (23 теста: классификация, manifest/синтетика, прогон/ошибки чтения/эмулятора/валидация/детерминизм, внедрённый оракул и артефакты, CLI синтетика/артефакты, manifest+`--include-local` на временном workspace, ошибки опций/путей, `skipIf(!duneAvailable)` локальный Dune 4 кадра с реальным оракулом); `tests/boundaries.test.ts` включает `oracle/corpus.ts`. Документация — `knowledge/corpus.md`, `AGENTS.md`, `README.md`, `ROADMAP.md`. Локально Dune 240 кадров доходит до меню, а оракул/эмулятор сохраняют эталонные кадры и трассы.
- **Ограничения 9.7:** классификация — детерминированная эвристика по VDP-кадрам и вводу (статичный экран = меню; анимированное меню без стабильной паузы — только по реакции на ввод; gameplay требует немедленной устойчивой динамики после события ввода); `start/select/x/y/l/r` и TH/6-кнопочный протокол эмулятором не моделируются (warning parity); `--oracle-frames` — отдельный прогон оракула; отчёты, артефакты и кэш — локальные gitignored dev-данные, в продукт/Remake Pack/Base Pack не входят.

### Этап 10: Авторазбор без конфига (Extractor) (~3–5 недель)

**Что делаем:**

- **10.1.** Карта кода/данных: обход от векторов, `JSR`/`JMP`, jump-таблицы, расширение покрытия fuzz-входами; границы функций, прямые/косвенные вызовы; кандидаты имён. **(реализовано: `services/extractor/src/core/code-map.ts` — `analyzeRomCodeMap`, zod-отчёт `code-map` v1, CLI `code-map`; статический обход векторов/прямых и косвенных вызовов/jump-таблиц/ссылок на данные, границы функций и кандидаты имён с evidence; `runM68kEmulator.collectCodeCoverage` + детерминированные fuzz-входы расширяют покрытие и открывают динамические точки входа; тесты `tests/code-map.test.ts`, документация `knowledge/code-map.md`)**
- **10.2.** Графика/спрайты/анимации/уровни/сцены из трасс VDP (данные уже распакованы игрой; декодеры сжатий — оптимизация, не обязательный путь). **(реализовано: `services/extractor/src/core/vdp-assets.ts` — `reconstructVdpTraceFrames`/`analyzeVdpTraceAssets`/`extractVdpAssetsFromRom`, zod-отчёт `vdp-assets` v1 + PNG сцен/спрайт-листа (`scenes/*.png`, `sprites/sheet.png`), CLI `extract-vdp-assets`; сцены/палитры/тайлсет/nametable-уровни/спрайт-кадры/циклы анимаций по состоянию VDP на границах кадров, без декодеров сжатия; тесты `tests/vdp-assets.test.ts`, документация `knowledge/vdp-assets.md`)**
- **10.3.** Таблицы данных, тексты, правила — из закономерностей чтения памяти; доказательства по каждому кандидату. **(реализовано: `services/extractor/src/core/data-map.ts` — `analyzeRomDataMap`, zod-отчёт `data-map` v1, CLI `data-map`; статические ссылки/индексные обращения из карты кода + трасса чтений ROM `runM68kEmulator` (`memoryTrace.addressRanges`/`includeInstructionAddress`); детерминированные fuzz-входы, `tables[]` (elementSize/elementCount/recordStride/role/references), `texts[]` (ASCII + static/runtime/table-pointer ссылки), `rules[]` (немедленные константы инструкций `immediates`/`operandSize` декодера 68000 с memory-context и evidence), валидация/хеш, тесты `tests/data-map.test.ts`, документация `knowledge/data-map.md`)**
- **10.4.** Звук из трасс; GEMS-парсеры переиспользуются там, где применимы.
- **10.5.** Автогенерация `autoconfig` с evidence/confidence; ручные конфиги не обязательны; diff с ручным конфигом Dune.
- **10.6.** Метрики по корпусу: покрытие кода, доля разобранных данных, частые пробелы.

**Результат:** новая игра разбирается сама; Dune-специфика помечена как необязательная.

### Этап 11: Рекомпиляция — точное ядро (Extractor + Runtime) (~4–6 недель)

**Что делаем:**

- **11.1.** M68k → IR с точной семантикой флагов; бэкенды TS (читаемость) и WASM (скорость/размер) из одного IR; AOT на сборке пака.
- **11.2.** Линковка всей программы: код, данные, код в RAM, jump-таблицы, косвенные вызовы с проверкой границ.
- **11.3.** HLE-устройства и модель памяти/прерываний/таймеров; покадровая синхронизация.
- **11.4.** Дифференциальная эквивалентность с оракулом на скриптах и fuzz-сценариях; запасная динамическая интерпретация для нестатических случаев с автоматической пометкой.
- **11.5.** Артефакт «точное ядро» в Base Pack (локально, не в git); карта функций с реализациями для диспетчера.

**Результат:** любой ROM исполняется точно на переносимом рантайме.

### Этап 12: Браузерное железо (Runtime) (~3–5 недель)

**Что делаем:**

- **12.1.** VDP-рендерер (Canvas/WebGL) из VRAM/CRAM/регистров: плоскости, окно, спрайты, приоритеты, скролл, палитровые циклы, DMA, H/V-счётчик; golden-сверка с оракулом.
- **12.2.** Аудио в AudioWorklet: YM2612 + PSG + DAC, синхронизация с кадром, запись PCM для тестов; Z80 — рекомпилированный или HLE.
- **12.3.** Ввод/регионы/сейвы (клавиатура/геймпад 3/6 кнопок, SRAM, save states, NTSC/PAL, reset).
- **12.4.** Сцены `native` в паке, режим точной копии в рантайме, переключатель `fidelity`/`remake`.
- **12.5.** Производительность (60 fps), бюджеты размера/старта, headless-режим, корпусный прогон в браузере.

**Результат:** любой ROM играет в браузере точно как оригинал — готовый продукт.

### Этап 13: Полный Mod SDK и Studio (~4–6 недель)

**Что делаем:**

- **13.1.** Разметка изменяемости в Extractor: имена сущностей/функций, привязки адресов памяти (игрок, камера, HP, инвентарь), события и точки-хуки; для неразобранных игр — адреса и функции по трассам.
- **13.2.** Слой `bindings`: подмена отображения и звука при сохранении оригинальной логики.
- **13.3.** `overrides`: замена функции по имени/адресу с контрактом (входы/выходы/регистры/память), проверка совместимости и трасс.
- **13.4.** Studio UI: дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука, инспектор сущностей, timeline трасс, diff кадров, предпросмотр с hot reload, панель конфликтов и регрессий.
- **13.5.** `patches` поверх открытой логики; перебазирование проекта на новую версию Base Pack.
- **13.6.** ИИ-ассистент Studio: работает только с Base Pack, разметкой и SDK; каждое изменение подтверждает headless-прогоном.
- **13.7.** Публикация: сборка модифицированной игры одной кнопкой; экспорт проекта (JSON-слои) отдельно от базы.

**Результат:** игру можно полноценно дорабатывать и публиковать; база обновляема.

### Этап 14: Автоматический семантический ремейк (~6–10 недель)

**Что делаем:**

- **14.1.** Автоаннотация и подъём IR в читаемый TS по подсистемам.
- **14.2.** Миграция «удушающим» методом: замена по одной подсистеме (ввод → движение → ИИ → бой → HUD → меню → карта) с проверкой по точному ядру.
- **14.3.** Автогенерация правил и данных без адаптеров под игру.
- **14.4.** Метрика «доля пересказанного кода» по каждой игре; рост от версии к версии. Dune первой доходит до 100% как эталон.

### Этап 15: Фабрика и корпус (параллельно с 10+)

**Что делаем:**

- **15.1.** Очередь «обработать всё»: кэш по хэшу, параллельность, продолжаемость, режимы «только точная копия» / «с ремейком».
- **15.2.** Паспорт качества A/B/C/D, кластеризация ошибок («одна причина — много игр»), автоочередь доработок, перепрогон корпуса после каждого улучшения.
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
| T4    | 11.5  | Dune целиком играется под рекомпиляцией, совпадение с оракулом                                                                                                                 |
| T5    | 12.5  | То же в браузере, 60 fps, без сети и ROM                                                                                                                                       |
| T6    | 13.7  | Dune модифицируется в Studio (визуал, звук, данные, логика) и публикуется                                                                                                      |
| T7    | 14.4  | Dune как семантический ремейк, все миссии                                                                                                                                      |
| T8    | 15.2  | Корпус ROM с паспортами качества и автоматическим перепрогоном                                                                                                                 |

### Риски и заранее принятые решения

- **Тайминг:** покадровой синхронизации может не хватить для raster-эффектов и H/V-счётчика → цикл-учёт M68k и точки синхронизации с VDP/аудио.
- **Экзотика ROM:** самомодифицирующийся код, код в RAM, защита от копирования, региональные проверки, SRAM → отдельные пункты в 11.2/11.4/12.3; запасная интерпретация.
- **Право:** рекомпилированный код — производная ROM; только локально; публичный артефакт — semantic-remake или сборка пользователя из своего ROM.
- **Не переинвестировать в ручную модель Dune:** текущий `GameRuntime`-срез — контракт рантайма, его ручные правила/сущности заменяются этапами 13–14.
- **Стоимость ИИ:** бюджеты на игру, ИИ не в детерминированном ядре.

### Порядок и зависимости

`8 → 9 → (10 ∥ 13 в части SDK/UI) → 11 → 12 → 13 → 14`; этап 15 идёт параллельно с 10+.

- 8 фиксирует контракт и границы сервисов, без которых модифицируемость не заложить в данные.
- 9 даёт эталон и трассы для 10, 11 и 12.
- 10 питает 11 (карта кода) и 13/14 (разметка, данные).
- 11 и 12 дают точную браузерную копию; 13 — полноценную модификацию и публикацию; 14 — автоматический ремейк.
- Закрытие каждого подэтапа — только зелёными `test + typecheck + build`.

## Этап 16: Горизонт (потом)

- Поддержка других консолей (NES, SNES, Game Boy) (по вопросам)
- Экспорт в современные движки (Godot, Unity) через JSON-конфиги на основе формата Remake Pack
- Дополнительные целевые игры и расширение универсальности экстракторов
