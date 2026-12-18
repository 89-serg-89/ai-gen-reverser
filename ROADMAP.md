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

## Этап 7: Горизонт (потом)

- Браузерный ремейк на HTML5 Canvas / Phaser.js
- Поддержка других консолей (NES, SNES, Game Boy) (по вопросом)
- Экспорт в современные движки (Godot, Unity) через JSON-конфиги
