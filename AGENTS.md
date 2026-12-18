# AGENTS.md — контекст для AI-агентов

Проект: ai-gen-reverser — оркестр AI-агентов для реверс-инжиниринга ROM Sega Genesis (.gen).
Стек: Node.js + TypeScript (ESM, NodeNext), vitest, Docker, radare2. Прогресс — по ROADMAP.md.

## Команды

- npm test — vitest (синтетическая фикстура ROM; r2/dune-сьюты скипаются без r2/ROM)
- npm run typecheck — tsc -p tests/tsconfig.json (src + tests)
- npm run build — tsc → dist/
- Интеграция с r2 и реальным ROM: docker-compose run --rm --entrypoint npm ai-reverser test
- CLI: `node dist/index.js <command>` (в Docker: `docker-compose run --rm ai-reverser <command>`)
  - `inspect <rom>` — разбор заголовка + `extracted/<game>/header.md`, определяет game config по `romFile`
  - `extract-graphics <rom>` — заглавный экран: `graphics.titleScreen` из конфига игры (или LLM-fallback) → `palette.json` + `title_screen.png`
  - `extract-palette <rom>` — палитра из `graphics.titleScreen.paletteSegments` конфига игры (все линии)
  - `extract-palette <rom> <address> [colorCount] [outputPath]` — точечное извлечение сырой CRAM-палитры по смещению в ROM (по умолчанию 16 цветов); `outputPath` — только внутри `workspace/extracted/`
  - `extract-sounds <rom>` — Этап 4.1: детекция Z80-звукового драйвера (GEMS/SMPS/custom) по `sounds.z80Driver` конфига или авто-поиском → `extracted/<game>/sounds/driver.json`
  - `extract-midi <rom> [track-name] [outputPath]` — Этап 4.2: MIDI из `sounds.music.<track-name>` конфига (по умолчанию `mainTheme` → `extracted/<game>/sounds/main_theme.mid`)
  - `extract-music <rom> [track-name]` — Этап 4.3: `SoundHunterAgent` извлекает все треки `sounds.music` (или один по имени) в `extracted/<game>/sounds/*.mid`; без `sounds.music` — LLM-поиск банка/трека
  - `analyze-function <rom> <address> [instructionCount] [outputPath]` — Этап 5.1: `RomInspectorAgent` → `LogicConverterTool` (r2 `DisassemblerTool` + детерминированный M68k→TS в `src/core/m68k.ts`) → `extracted/<game>/logic/sub_<addr>.ts`; `instructionCount` 1..1000 (по умолчанию 100)
  - `analyze-logic <rom> [function-name]` — Этап 5.2: `TeamLeadAgent` итеративно запускает `LogicAnalyzerAgent` для ключевых функций из `logic.functions` конфига, LLM-поиска или детерминированного скана сигнатур ROM → `extracted/<game>/logic/<snake_name>.ts`
  - `full-reverse <rom>` — Этап 5.3: `FullReverseAgent` — инспекция + графика (`AssetHunterAgent`) + звук (детектор драйвера + `SoundHunterAgent`) + логика (`TeamLeadAgent`) → `extracted/<game>/manifest.json` и `report.md`; при ошибке любой секции пайплайн продолжает остальные, пишет отчёт с ошибками и завершается кодом 1
  - `emulate <rom> [address] [maxSteps] [output-path]` — Этап 6.3: `EmulatorStateTool` (`emulate_m68k`) — запуск встроенного M68k-эмулятора на N инструкций (по умолчанию reset PC, 1000 шагов) для проверки гипотез; печатает stop reason, регистры/флаги, I/O-обращения, trace; `outputPath` только внутри `workspace/extracted/`
- После изменения кода нужен `docker-compose build`: `docker-compose run` не пересобирает существующий образ

## Конвенции (нарушать нельзя)

- Относительные импорты только с .js: "../types/index.js" (NodeNext)
- Внешние процессы — только execFile с argv, никогда exec со строкой
- Инструменты проекта (src/tools) работают только внутри workspace/ (path-guard) — это инвариант рантайма; тебя, coding-агента, он не ограничивает в правке src/tests
- r2 — только для файлов workspace (command-policy)
- ROM-файлы не коммитим (workspace/roms/ в .gitignore); тесты — на фикстуре tests/helpers/fixture-rom.ts
- Извлечённые данные не коммитим (workspace/extracted/ в .gitignore) — это производные лицензированного ROM
- Числа/адреса в отчётах — детерминированный рендер из RomInfo, не через LLM
- По выполнению задачи, комитить запрещено

## Процесс

- Этап ROADMAP закрывается только зелёными test + typecheck + build
- Перед работой сверяться с последним коммитом main
- Коммиты: "step N: описание" (инфра — "chore: описание")

## Карта кода

- `src/core` — цикл агента / LLM-провайдер / шина / shared-context / `report-renderer` (детерминированный Markdown заголовка) / `full-report` (типы манифеста и детерминированный рендер единого `report.md` Этапа 5.3) / `gfx` (графика Genesis) / `sound` (детекция Z80-звуковых драйверов) / `midi` (парсер GEMS-подобных музыкальных банков Dune + генератор SMF MIDI) / `m68k` (парсер вывода r2 и детерминированный конвертер M68k → TypeScript) / `m68k-emulator` (Этап 6.3: детерминированный эмулятор подмножества M68k: ROM + 64KB RAM + логирование I/O, декодирование сырых опкодов, регистры/флаги/trace/такты) / `logic` (детерминированные сигнатуры функций Genesis и скан портов ROM)
- `src/core/gfx.ts` — переиспользуемые примитивы графики:
  - `parseAddress` — hex-строка `0x...` или число → integer
  - `cramWordToRgb`, `rgbToHex`, `parseCramBuffer` — CRAM BGR 3-bit → RGB; `parseCramBuffer` разбивает на палитровые линии по 16 цветов
  - `decodeDuneLzss`, `decodeDuneTileList`, `decodeDunePlaneStream` — декодеры Dune LZSS / списков чанков (Dune-specific)
  - `decodeKosinski`, `decodeNemesis`, `decodeEnigma` — детерминированные декодеры Kosinski (LZSS, дескрипторы LSB-first), Nemesis (4bpp тайлы, префиксное дерево, inline-RLE, XOR-режим) и Enigma (словарное сжатие 16-битных big-endian слов); опции `{ maxOutputBytes? }`, проверка границ/повреждённых потоков
  - `decodeTileIndices`, `renderViewport`, `palettesFromJson`, `bytesToWords` — декодирование 4bpp тайлов 8×8 и рендер viewport в PNG (flips, palette line, прозрачность color 0)
- `src/tools` — инструменты: `rom-parser`, `disassembler`, `asset-extractor`, `palette-extractor-tool` (`PaletteExtractorTool`), `tile-decoder-tool` (`TileDecoderTool`), `sound-driver-detector-tool` (`SoundDriverDetectorTool`), `midi-converter-tool` (`MidiConverterTool`), `logic-converter-tool` (`LogicConverterTool`), `emulator-state-tool` (`EmulatorStateTool`, `emulate_m68k`), `knowledge-search-tool` (`KnowledgeSearchTool`), `workspace`, `git`, `command`, `policy`, `path-guard`
- `src/agents` — `rom-inspector-agent` (`RomInspectorAgent`), `asset-hunter-agent` (`AssetHunterAgent`, включая `huntSounds`), `sound-hunter-agent` (`SoundHunterAgent`), `logic-analyzer-agent` (`LogicAnalyzerAgent`), `team-lead-agent` (`TeamLeadAgent`), `full-reverse-agent` (`FullReverseAgent`)
- `src/index.ts` — CLI-роутер и `printUsage`
- `src/web` — локальный веб-просмотрщик извлечённых ассетов: `server.ts` (HTTP-сервер на `node:http`, безопасная раздача только из `workspace/extracted/`, маршруты `/`, `/game/<game>/`, `/view/<game>/<path>`, `/raw/<game>/<path>`, защита от traversal/symlink-escape, CSP/экранирование) и `pages.ts` (HTML-страницы списка игр, каталога игры с `manifest.json`/`report.md`, превью PNG/палитр/JSON/Markdown/логики/MIDI и бинарных файлов)
- `tests` — vitest + фикстура `tests/helpers/fixture-rom.ts`; `knowledge` — справки по Genesis (включая `sound-drivers.md` для Этапа 4, `m68k-to-ts.md` и `logic-patterns.md` для Этапа 5, `compression-algorithms.md` для Этапа 6.5); `workspace` — `roms/extracted/games-configs`

## Этап 6: Structured outputs и RAG по knowledge/ (реализовано)

- `src/core/structured-output.ts` — JSON Schema (`StructuredOutput { name, schema, strict?, }`) для финальных ответов LLM: `LOGIC_FUNCTIONS_STRUCTURED_OUTPUT`, `MUSIC_TRACKS_STRUCTURED_OUTPUT`, `TITLE_SCREEN_STRUCTURED_OUTPUT`. Схемы повышают надёжность, но zod-валидация ответов в агентах остаётся обязательной.
- `LLMProvider.chat(messages, tools?, options?)` — `ChatOptions.responseFormat?: StructuredOutput`; `BaseAgent` принимает 6-й необязательный параметр `structuredOutput` и передаёт его в каждый `chat`. LLM-ветки `LogicAnalyzerAgent`, `SoundHunterAgent`, `AssetHunterAgent` создают `BaseAgent` с соответствующей схемой.
- `OpenAIProvider`: при `responseFormat` отправляет `response_format: { type: "json_schema", json_schema: { name, schema, strict } }`; при ошибке провайдера о неподдержке `response_format`/`json_schema` (400/404/422) повторяет запрос без схемы и запоминает это для следующих вызовов. Прочие ошибки не повторяются.
- **RAG по `knowledge/`** (`src/core/knowledge.ts`): детерминированный локальный лексический поиск без внешних сервисов — Markdown режется на секции по заголовкам (заголовки внутри code fence игнорируются), токены нормализуются/стеммятся (русский/английский, стоп-слова), секции ранжируются BM25-подобной оценкой с весом заголовка. Экспорт: `getKnowledgeRoot` (`KNOWLEDGE_PATH` или `<app>/knowledge`), `tokenizeKnowledgeText`, `normalizeKnowledgeToken`, `loadKnowledgeChunks`, `searchKnowledge`, `formatKnowledgeMatches`, `retrieveKnowledgeContext`, `buildKnowledgePromptSection`; индекс кэшируется по mtime/size файлов.
- `KnowledgeSearchTool` (`name: "search_knowledge"`): `{ query, maxResults?, maxChars? }` → `{ query, terms, totalChunks, matches: [{ path, title, heading, score }], text, truncated, note? }`; подключён к инструментам LLM-веток `LogicAnalyzerAgent`, `AssetHunterAgent`, `SoundHunterAgent`. Их discovery-промпты автоматически дополняются релевантным контекстом (`buildKnowledgePromptSection`, до 2500 символов) по теме задачи (VDP/графика, GEMS/звук, 68k-логика).
- CLI `search-knowledge <query...>` — поиск по `knowledge/` без ROM и LLM (печатает path/heading/score и отформатированный текст).
- Тесты: `tests/llm-provider.test.ts`, `tests/agent.test.ts`, `tests/knowledge.test.ts` (+ CLI smoke в `tests/cli-inspect.test.ts`).

## Веб-интерфейс просмотра ассетов (Этап 6)

- `src/web/server.ts` — `startWebServer({ workspaceRoot?, extractedRoot?, host?, port? })` → `{ server, host, port, url, extractedRoot, close }`; слушает только `127.0.0.1` по умолчанию, порт по умолчанию 3000. Источник — `<workspace>/extracted`; файлы отдаются только после лексической и realpath-проверки внутри `extracted`, сегменты с `..`, `/`, `\`, NUL и пустые отклоняются. Только `GET`/`HEAD`; ответы с `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, для HTML — CSP без скриптов. Raw-ответы: только белый список Content-Type (`.png`, `.json`, `.mid`, `.md`, `.ts`, `.txt`), неизвестные — `application/octet-stream` с `Content-Disposition: attachment`; HTML из extracted не отдаётся.
- `src/web/pages.ts` — серверный рендер HTML без клиентского JS: главная (список игр), `/game/<game>/` (сводка `manifest.json`, ссылки на graphics/sound/logic, миниатюры PNG, список файлов, безопасно отрендеренный `report.md`), `/view/<game>/<path>` (PNG, палитра свотчами, pretty JSON, безопасный Markdown, TS/текст в `<pre>`, MIDI, бинарные файлы), `/raw/<game>/<path>` — сырой файл. Весь пользовательский текст/имена экранируются `escapeHtml`; Markdown-рендер сначала экранирует HTML. `renderGamePage`, `renderFilePage`, `renderHomePage`, `renderMarkdownSafe`, `escapeHtml`, URL-хелперы `gameUrl`/`viewUrl`/`rawUrl`.
- CLI `web [port] [host]` (ROM не требуется, без LLM): запускает сервер и печатает `Web viewer: http://...`, `Extracted root: ...`; порт 1..65535, хост по умолчанию `127.0.0.1`. В Docker для доступа с хоста: `docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0`.
- Тесты: `tests/web-viewer.test.ts` (главная/игра/манифест, PNG, палитра, MIDI, Markdown, экранирование, traversal/symlink/405/HEAD, валидация опций), CLI smoke в `tests/cli-inspect.test.ts`.

## Этап 6.3: EmulatorStateTool (M68k-эмулятор для валидации гипотез)

- `src/core/m68k-emulator.ts` — детерминированный эмулятор подмножества Motorola 68000, декодирует сырые опкоды из ROM: адресное пространство `GenesisMemory` (ROM read-only + 64KB work RAM `0xFF0000–0xFFFFFF`, остальные адреса — логируемые I/O: чтение возвращает 0, запись игнорируется), регистры `d0–d7/a0–a7/usp/pc/sr`, флаги `C/V/Z/N/X`. Экспорт: `runM68kEmulator(rom, options)`, `GenesisMemory`, типы `EmulatorOptions`/`EmulatorResult`/`M68kStopReason`/`EmulatorTraceEntry`.
- Поддерживается практическое подмножество 68000: MOVE/MOVEA/MOVEQ/MOVEM/MOVEP, LEA/PEA/LINK/UNLK/MOVE USP/EXG/SWAP/EXT, ADD/SUB/ADDA/SUBA/ADDI/SUBI/ADDQ/SUBQ/ADDX/SUBX, CMP/CMPA/CMPI/CMPM/NEG/NEGX/CLR/NOT/TST/TAS, MULU/MULS/DIVU/DIVS, AND/OR/EOR + immediate-формы и CCR/SR, BTST/BCHG/BCLR/BSET, сдвиги/вращения (AS/LS/ROX/RO всех размеров, регистр и память), ABCD/SBCD/NBCD, BRA/BSR/Bcc/DBcc/Scc/JMP/JSR/RTS/RTE/RTR/NOP/STOP/RESET/TRAP/TRAPV/ILLEGAL, все EA-режимы 68000. Неподдерживаемое/нелегальное → останов с `stopReason` (`unsupported-opcode`, `line-a`, `line-f`, `illegal`, `trap`, `stop`, `division-by-zero`, `address-error`, `step-limit`, `cycle-limit`, `returned`).
- Семантика запуска: `PC`/`SSP` из векторов ROM (можно переопределить `address`/`registers`), на стек кладётся сентинел `0`, поэтому `RTS` верхнего уровня даёт `returned`; `initialMemory` пишет RAM/память до старта; `trace` хранит последние N инструкций, `memoryWrites` — записи в RAM (с лимитом), `ioReads`/`ioWrites` агрегированы. Такты — приближённая детерминированная оценка (для `maxCycles`), не аппаратная точность. Нет VDP/Z80/прерываний/68020+/FPU — см. `knowledge/emulator.md`.
- `EmulatorStateTool` (`name: "emulate_m68k"`): `{ romPath, address?, maxSteps? (1..100000, default 1000), maxCycles? (1..10000000), traceLimit? (0..200, default 20), maxRecordedWrites? (0..1000, default 100), registers?, initialMemory?, outputPath? }` → форматированный JSON состояния (hex-регистры/адреса) `{ entryPoint, steps, cycles, halted, stopReason, stopAddress, registers, ioReads, ioWrites, romWrites, memoryWriteCount, memoryWrites, memoryWritesTruncated, trace, warnings, savedPath }`; `outputPath` только внутри `workspace/extracted/` (path-guard + symlink realpath).
- CLI `emulate <rom> [address] [maxSteps] [output-path]`: печатает `Emulator halted/stopped: <reason> at <addr>`, `Steps/Cycles`, `PC/SR/SP`, `D0-D7`, `A0-A7`, `Flags`, I/O-обращения, `Trace`, warnings и путь сохранённого JSON.
- `LogicAnalyzerAgent` в LLM-discovery получает обёртку `emulate_m68k` (с запретом `outputPath`, как у `translate_m68k_function`) и подсказку в системном промпте использовать эмулятор для проверки гипотез; `knowledge/emulator.md` попадает в RAG-контекст.
- Тесты: `tests/m68k-emulator.test.ts` (ядро: инструкции/флаги/ветви/стек/I/O/лимиты), `tests/emulator-state-tool.test.ts` (инструмент), CLI smoke в `tests/cli-inspect.test.ts`.

## Сжатие графики (Этап 6.5): Kosinski, Nemesis, Enigma (реализовано)

- `src/core/gfx.ts` — `decodeKosinski(rom, srcOffset, { maxOutputBytes? })`, `decodeNemesis(...)`, `decodeEnigma(...)`: детерминированные декодеры с проверкой границ ROM, лимитом выхода по умолчанию 4 МБ и ошибками на обрыв/невалидные ссылки/конфликты кодов. Kosinski — 16-битные дескрипторы LSB-first, полное/короткое совпадение, граница `0xA000`, терминатор `ext == 0`; Nemesis — 16-битный BE заголовок (число тайлов + XOR-флаг), таблица префиксных кодов до `0xFF`, зарезервированный inline-RLE `0b111111`, выход `tileCount * 32` байт; Enigma — 6-байтный BE заголовок (`packetLength`, `bitfieldMask`, `incrementingValue`, `commonValue`), MSB-first поток с режимами 0/1/2/3, сериями increment/common и flags по маске.
- Интеграция: `GraphicDataFormat` (`src/types/index.ts`), zod-схема и structured output `TITLE_SCREEN_STRUCTURED_OUTPUT`, `TileDecoderTool` (`decode_tiles`) — форматы `kosinski`/`nemesis`/`enigma` для `tiles` и `planes` (в `nemesis` число тайлов задаёт поток, `count` опционален для проверки/обрезки); промпт `AssetHunterAgent` и RAG-запрос обновлены.
- Документация: `knowledge/compression-algorithms.md` (форматы, конфиг `graphics.titleScreen`, ограничения: нет Kosinski Moduled/Kosinski+, little-endian Enigma, компрессоров и автоопределения). Тесты: `tests/gfx-compression.test.ts`, интеграция в `tests/tile-decoder.test.ts`.

## Графика (Этап 3): на что опираться

- **Источник правды по адресам — конфиг игры** `workspace/games-configs/<id>.json`, а не хардкод в коде. `RomInspectorAgent` сопоставляет ROM с конфигом по `romFile` (относительно `workspace/roms`, полный workspace-путь или basename) и кладёт `gameConfig` в `sharedContext`.
- Схема `GameConfig` / `TitleScreenConfig` — в `src/types/index.ts`:
  - `graphics.titleScreen.tiles`: `{ address, format?: "none"|"dune-lzss"|"dune-lzss-list"|"kosinski"|"nemesis"|"enigma", count? }`; для `format: "none"` `count` обязателен (32 байта на тайл)
  - `planes[]`: `{ address, format?, width, height?, offsetX?, offsetY?, transparentColor0? }`; порядок — фон (plane B), затем передний план (plane A)
  - `paletteSegments[]`: `{ address, paletteCount? | colorCount? }`; сегменты склеиваются в один `palette.json` (`paletteCount` — число 16-цветных линий)
  - `viewport?: { widthTiles?, heightTiles? }` (по умолчанию 40×28 тайлов = 320×224)
  - `knownAddresses` — справочные адреса; пайплайн извлечения использует именно `graphics.titleScreen`.
- **`PaletteExtractorTool`** (`name: "extract_palette"`): принимает `{ romPath, address?, colorCount?, paletteCount?, segments?, outputPath? }`; возвращает `{ colorCount, paletteCount, palettes, savedPath }`. JSON содержит `source.segments`, `colorCount`, `palettes[].colors[]` (`cram`, `rgb`, `hex`). `outputPath` обязателен внутри `workspace/extracted/`.
- **`TileDecoderTool`** (`name: "decode_tiles"`): принимает `{ romPath, outputPath, palettePath | palettes, tiles, planes, viewport? }`; рендерит PNG через `pngjs` в `workspace/extracted/`. `palettePath` читается только из `workspace/extracted/`.
- **`AssetHunterAgent.hunt(romPath)`**: при необходимости запускает `RomInspectorAgent`; берёт `scene = context.gameConfig.graphics.titleScreen`; если сцены нет — без LLM бросает ошибку про добавление секции в конфиг, с LLM пытается найти сцену; затем `PaletteExtractorTool(segments)` → `TileDecoderTool` → `extracted/<game>/graphics/{palette.json,title_screen.png}`.
- **`extract-palette` в CLI**: без адреса берёт `paletteSegments` заглавного экрана из конфига игры; с адресом — низкоуровневый режим для отдельной палитры (например, `0x0A6D98 16` у Dune — только палитра 0). Адрес и число цветов — параметры конкретного вызова, не настройка игры.

### Границы текущего этапа

- Пока извлекается только заглавный экран (одна сцена `graphics.titleScreen`), не все медиа-ассеты игры.
- Dune LZSS и chunk-list (`dune-lzss`, `dune-lzss-list`) — специфичны для Dune; Kosinski (`kosinski`), Nemesis (`nemesis`) и Enigma (`enigma`) реализованы в Этапе 6.5 (подробности — `knowledge/compression-algorithms.md`, раздел «Сжатие графики»). Спрайты/анимации/уровни и прочие форматы сжатия (Kosinski Moduled/Plus, little-endian Enigma) — не реализованы.
- Для другой игры с несжатыми данными достаточно описать `graphics.titleScreen` с `format: "none"` и нужными адресами; для сжатых форматов нужен один из поддерживаемых декодеров (Dune, Kosinski, Nemesis, Enigma) или новый декодер.
- Результаты пишутся только в `workspace/extracted/`; ROM и извлечённые ассеты не коммитить.

## Звук (Этап 4.1): на что опираться

- В статическом ROM нет Z80 RAM: драйвер — это Z80-образ в ROM, который 68k копирует в `0xA00000–0xA01FFF`. Адрес/размер в конфиге игры — `sounds.z80Driver: { address, size? }`, подсказка семейства — `soundDriver` (`GEMS`/`SMPS`/`custom`). Для Dune: `address: "0x002952"`, `size: 6282`, entry `0x08C3`, SP `0x1B20`.
- `src/core/sound.ts` — `detectSoundDriver`, `analyzeZ80Entry`, `analyzeZ80HardwareAccess`, `inferDriverSizeFromRom`, `findZ80EntrySignatures`, `findCopyReferencedDrivers`; детекция эвристическая (заголовок `DI; IM 1; LD SP; JP`, ASCII-теги GEMS/SMPS, SP 0x1Bxx для GEMS / 0x1Fxx для SMPS, ссылки на YM2612/PSG, 68k-паттерны `LEA abs.L/(d16,PC)/(xxx).W`, `MOVEA.L/W #imm`), подсказка конфига участвует в ранжировании кандидатов и не скрывает конфликт: при конфликте `driver` = структурное семейство ROM, `confidence: "low"`, `hintConflict: true`, сама подсказка в `hint`.
- `SoundDriverDetectorTool` (`detect_sound_driver`): `{ romPath, address?, size?, driverHint?, outputPath? }` → `{ driver, confidence, hint, hintConflict, mode, romAddress, size, entryOffset, stackPointer, evidence, candidateCount, savedPath }`; `outputPath` только внутри `workspace/extracted/`.
- CLI `extract-sounds <rom>`: `RomInspectorAgent` → детекция по `sounds.z80Driver`/`soundDriver` (или авто-поиск) → `extracted/<game>/sounds/driver.json`; при `driver: "unknown"` завершается с кодом 1.
- Границы Этапа 4.1: только детекция драйвера и отчёт. Документация — `knowledge/sound-drivers.md`.

## Звук (Этап 4.2): MIDI из GEMS-подобных банков Dune

- Конфиг: `sounds.music.<key> = { title?, bankAddress, songId, durationTicks? }` (схема `MusicTrackConfig`/`GameSoundConfig`). Для Dune: `mainTheme` → `bankAddress: "0x0CF970"`, `songId: 0`, `durationTicks: 3072` (6 треков, 1026 нот, ~75.43 с, 9 темповых событий).
- Формат банка Dune (подробно в `knowledge/sound-drivers.md`): bank → u16 LE таблица смещений песен → заголовок `u8 trackCount + trackCount*u16 смещений треков`; трек — поток событий: `0x00..0x5F` нота (MIDI pitch = note + 12), `0x60..0x7F` команды (0x61 инструмент, 0x64/0x65 цикл, 0x68 темп, 0x6c и др., 0x6f относительный переход, 0x70/0x71 таблица+условный переход), `0x80..0xBF` base64-VLQ gate-длительности, `0xC0..0xFF` base64-VLQ задержки до следующего события.
- Темп: `inc = floor((value + 0x28) * 436 / 256)`, `ticks/sec = 60 * inc / 256`; MIDI: PPQ 480, 20 MIDI-тиков на тик драйвера, tempo meta `round(102400000 / inc)` мкс/четверть. Темпо-карта и глобальная громкость (`0x72 04/05`) — общие для всех треков.
- `MidiConverterTool` (`name: "convert_to_midi"`): `{ romPath, bankAddress, songId, durationTicks?, title?, outputPath? }` → `{ savedPath, midiSize, trackCount, noteCount, tempoEventCount, durationSeconds, tracks[] }`; `outputPath` только внутри `workspace/extracted/` (path-guard + symlink realpath). TMK: `src/core/midi.ts` (`parseGemsSong`, `buildMidiFromGemsSong`, `convertGemsSongToMidi`).
- CLI `extract-midi <rom> [track-name] [outputPath]`: `RomInspectorAgent` → `sounds.music.<track-name>` (по умолчанию `mainTheme`, имя файла snake_case → `main_theme.mid`) → `MidiConverterTool`.
- Границы Этапа 4.2: извлекаются нотации/темп/инструменты/громкость/циклы из Dune-совместимых банков (мультитрековые песни на музыкальном тике). Треки с 60Hz effect-clock (команда `0x6d`, однотрековые джинглы/SFX) для MIDI не поддерживаются и отклоняются. Патчи YM2612 в MIDI не разворачиваются (instrument index → program change); арпеджио/эффекты-модуляции не разворачиваются.

## Звук (Этап 4.3): SoundHunterAgent — агент поиска музыки

- `SoundHunterAgent` (`src/agents/sound-hunter-agent.ts`) — аналог `AssetHunterAgent` для звука; `AssetHunterAgent.huntSounds(romPath, { trackKey? })` делегирует в него.
- Детерминированный путь: если в конфиге игры (совпадающем с ROM) есть `sounds.music`, агент валидирует его схемой и конвертирует все треки (или только `trackKey`) в `extracted/<game>/sounds/<snake_case-ключа>.mid` (та же логика `src/core/midi.ts`, что у `MidiConverterTool`), пишет ассеты `type: "sound", format: "midi"` в `sharedContext` и возвращает `{ game, source: "config", tracks[] }`.
- Config-ветка валидирует `sounds.music` той же zod-схемой `musicTracksConfigSchema` до конвертации, ключи проверяются через `Object.hasOwn`; пакетное извлечение сначала конвертирует все треки в память (без частичных файлов/ассетов при ошибке на N-м треке), затем пишет файлы и регистрирует ассеты.
- LLM-fallback: без `sounds.music` и без LLM — понятная ошибка про `sounds.music`/`OPENAI_API_KEY`; с LLM — `BaseAgent` с `SOUND_HUNTER_SYSTEM_PROMPT` и инструментами (`r2`, bytes, `detect_sound_driver`, `convert_to_midi`, workspace). LLM возвращает JSON `{ "tracks": { "<key>": { "title"?, "bankAddress", "songId", "durationTicks"? } } }`; ответ валидируется zod-схемой `musicTracksConfigSchema`, проверяется реальной конверсией `convertGemsSongToMidi` и проверкой содержательности (`assertMeaningfulGemsSong`: есть ноты, валидные длительности/pitch/velocity, трек завершается `0x60` или доходит до конца окна); при ошибке — до 2 попыток с feedback. Результат `source: "llm"`.
- CLI `extract-music <rom> [track-name]`: `RomInspectorAgent` → `SoundHunterAgent.huntSounds` → печать `MIDI saved: workspace/...` и метаданных треков.
- Границы Этапа 4.3: агент ищет музыкальные треки в GEMS-подобных банках Dune; SFX/PCM/патчи YM2612 и 60Hz effect-clock по-прежнему не поддерживаются.

## Логика (Этап 5.1): детерминированный M68k → TypeScript

- `src/core/m68k.ts` — чистый парсер вывода `r2 pd` (M68k/Capstone, `scr.color=0`) и детерминированный конвертер одной функции в самодостаточный TS-модуль. Публичные функции: `parseM68kNumber`, `parseM68kRegister`, `parseM68kOperand`, `parseM68kDisassembly`, `convertM68kToTypeScript`, `defaultFunctionName`, `isValidTsIdentifier`, `logicFunctionFileName`; константы `DEFAULT_LOGIC_INSTRUCTION_COUNT = 100`, `MAX_LOGIC_INSTRUCTION_COUNT = 1000`.
- Формат вывода конвертера: `export interface M68kMemory` (`read8/16/32`, `write8/16/32`), `export type M68kSize`, `export function <name>(memory: M68kMemory): void`; внутри — `d0–d7`, `a0–a6`, `sp`, `sr`, `flags {n,z,v,c,x}`, хелперы (`read/write*`, `_mask`, `_bits`, `_signExtend`, `_writeD`, `_writeA`, `_setLogicFlags`, `_setAddFlags`, `_setSubFlags`, `_getCCR`, `_setCCR`, `_shift`) и state machine `while (true) { switch (pc) { case 0x...: { ... } default: return; } }`. Переходы, вызовы (`jsr`/`bsr`), циклы (`bra`/`Bcc`/`DBcc`) сохраняются через `pc`; возврат из подпрограмм — `rts` → `return`.
- Поддерживаемые инструкции: `nop`, `rts/rte/rtr/trap/stop/illegal/reset`; `move/movea/moveq`, `lea/pea`; `add/addx/adda/addq/addi`, `sub/subx/suba/subq/subi`; `and/andi/or/ori/eor/eori`, `cmp/cmpa/cmpi`; `clr/tst/not/neg/swap/ext/exg`, `mulu/muls`, `divu/divs`, `btst/bchg/bclr/bset`, `lsl/lsr/asl/asr/rol/ror`, `movem`, `link/unlk`, `tas`; ветви `bra`/`bsr`/`jmp`/`jsr`, `Bcc`, `DBcc`. Всё остальное превращается в `// TODO(unsupported): ...` и попадает в `warnings` (конвертация не падает).
- Особенности парсера r2 m68k: плагин `m68k` (Capstone) печатает immediate без `#` (`moveq 0x0, d0`), а абсолютные адреса с суффиксом `.w`/`.l` (`0xc00004.w`), PC-relative — как абсолютный target (`0x000302(pc)`); источники разбираются с учётом роли операнда, `a7` нормализуется в `sp`, `r0..r15` поддерживаются.
- `LogicConverterTool` (`name: "translate_m68k_function"`): `{ romPath, address, instructionCount?, name?, description?, outputPath? }` → `{ savedPath, name, address, endAddress, instructionCount, typescript, warnings, signatures, suggestedName }`; дизассемблер инжектируется в конструктор для тестов; `outputPath` только внутри `workspace/extracted/` (path-guard + symlink realpath); без `outputPath` возвращает `typescript` без записи. В шапку TS добавляются `// Description: ...` и `// Note: Detected signature ...` (сигнатуры считает `src/core/logic.ts`).
- CLI `analyze-function <rom> <address> [instructionCount] [outputPath]`: `RomInspectorAgent` → `LogicConverterTool` (r2 `DisassemblerTool` + `src/core/m68k.ts`) → `extracted/<game>/logic/<snake_name>.ts`; по умолчанию имя `sub_<hex адреса>` (например `sub_4000`).
- Границы Этапа 5.1: детерминированный перевод ограниченного окна инструкций (1..1000) одной функции без LLM; без анализа границ функции/вызовов между функциями. Результирующий TS синтаксически валиден, но не является полным эмулятором: исключения/прерывания/привилегированные инструкции и точные тайминги не моделируются; детали и ограничения — `knowledge/m68k-to-ts.md`.

## Логика (Этап 5.2): LogicAnalyzerAgent и TeamLeadAgent

- `src/core/logic.ts` — чистый детерминированный анализ сигнатур: `analyzeM68kInstructions`/`analyzeM68kDisassembly` (сигнатуры `controller-read`, `vblank-wait`, `main-loop`, `jump-table`, `math`, `struct-access`, `suggestedName`, evidence), `logicAnalysisComments`, `isControllerPortAddress`, `isVdpPortAddress`, `scanRomForSignatureCandidates(rom)` (поиск в сыром ROM 32-битных big-endian ссылок на `0xA10003`/`0x00A10005`/`0xC00004` и эвристический старт функции по ближайшему `LINK A6`/`RTS`/`RTE`).
- Конфиг игры: `logic.functions.<functionName> = { address, instructionCount?, description? }` (схема `LogicFunctionConfig`/`GameLogicConfig` в `src/types/index.ts`). Ключ — осмысленный валидный TS-идентификатор (`camelCase`), `sub_<addr>` запрещён схемой. План: `LogicAnalyzerAgent.plan(romPath, { functionKey? })` → `{ game, source: "config" | "llm" | "signatures", functions }`.
- `LogicAnalyzerAgent` (`src/agents/logic-analyzer-agent.ts`): `plan()` берёт `logic.functions` (валидация zod `logicFunctionsConfigSchema`), иначе при LLM — `BaseAgent` с `LOGIC_ANALYZER_SYSTEM_PROMPT` и инструментами (`disassemble`, `extract_bytes`, `translate_m68k_function`, workspace), иначе — детерминированный скан сигнатур. LLM возвращает JSON `{ "functions": { "<name>": { "address", "instructionCount"?, "description"? } } }`, ответ валидируется схемой (запрет `sub_*`), проверяется реальной конвертацией `translate_m68k_function` (с feedback до 2 попыток). `analyze(romPath, { functionKey?, plan? })` конвертирует все выбранные функции в память (через `LogicConverterTool` без `outputPath`, атомарно до записи), пишет `extracted/<game>/logic/<snake_name>.ts`, регистрирует ассет `type: "logic", format: "typescript"`, возвращает `{ game, source, functions: [{ key, name, address, endAddress, instructionCount, filePath, warnings, signatures, description? }] }`. Проверка коллизий snake_case-файлов, `Object.hasOwn`, игнор несоответствующего `gameConfig`.
- `TeamLeadAgent` (`src/agents/team-lead-agent.ts`): `analyzeLogic(romPath, { functionKey? })` один раз получает план через `LogicAnalyzerAgent.plan()` и итеративно запускает `LogicAnalyzerAgent.analyze(..., { functionKey, plan })` для каждой ключевой функции (LLM-поиск не повторяется на каждую функцию).
- CLI `analyze-logic <rom> [function-name]`: `RomInspectorAgent` → `TeamLeadAgent.analyzeLogic` → печать `Logic saved: workspace/...`, метаданных функций (адрес/инструкции/сигнатуры/description/warnings).
- Документация/шаблоны: `knowledge/logic-patterns.md` (чтение джойстика, VBlank/главный цикл, структуры юнитов, бой, jump-таблицы, имена `readJoystickInput`/`updateUnitPosition`/`calculateCombat`, ограничения). Тесты: `tests/logic-analysis.test.ts`, `tests/logic-analyzer-agent.test.ts`, дополнения в `tests/logic-converter-tool.test.ts`, CLI smoke в `tests/cli-logic.test.ts`.
- Границы Этапа 5.2: используется тот же конвертер одного окна инструкций (1..1000) без межфункционального графа вызовов/переименования `JSR`-целей; скан ROM — эвристика для подсказок/fallback; LLM даёт осмысленные имена/описания, без LLM доступны конфиг и авто-имена по сигнатурам. Сведение графики/звука/логики — Этап 5.3 (`full-reverse`).

## Полный пайплайн (Этап 5.3): FullReverseAgent и full-reverse

- `src/core/full-report.ts` — типы `FullReverseManifest` (`schemaVersion: 1`, `game`, `romPath`, `ok`, `header: RomInfo`, секции `graphics`/`sound`/`logic`, `assets`, `warnings`; статусы секций `ok`/`partial`/`failed`) и детерминированный рендер `renderFullReportMarkdown(manifest)` единого Markdown-отчёта (Summary, Graphics, Sound с треками, Logic с функциями/описаниями/сигнатурами, Assets, Warnings). Числа/адреса/пути берутся только из манифеста, не из LLM.
- `FullReverseAgent` (`src/agents/full-reverse-agent.ts`, опции `llm?`, `llmUnavailableReason?`, `disassembler?` для тестов; совместим с `Agent` через `run(task)`): `reverse(romPath)` → `{ manifest, reportPath, manifestPath }`.
  - Сначала `RomInspectorAgent.inspect(romPath)` (контекст, `header.md`), затем независимо выполняет три секции: графика (`AssetHunterAgent.hunt`), звук (детекция Z80-драйвера по `sounds.z80Driver`/`soundDriver` → `sounds/driver.json` + `SoundHunterAgent.huntSounds`), логика (`TeamLeadAgent.analyzeLogic`).
  - Ошибка одной секции/подсекции не прерывает остальные: она попадает в `warnings`, поле `error`/`driverError`/`musicError` и даёт статус `failed` (звук — `partial`, если упал только драйвер или только музыка). `manifest.ok = true` только если все три секции `ok`.
  - `assets` — детерминированный индекс извлечённого: графика (`palette.json`, `title_screen.png`), звук (`driver.json`, `*.mid` при наличии `savedPath`/треков), логика (`*.ts`); пути workspace-относительные.
  - После секций всегда (если ROM распарсен) пишутся `extracted/<game>/manifest.json` (JSON-манифест) и `extracted/<game>/report.md` (`renderFullReportMarkdown`), даже при ошибках секций. Запись через `resolveExtractedOutputPath` (path-guard + symlink realpath).
- CLI `full-reverse <rom>`: `FullReverseAgent.reverse(romPath)` → печать `Title screen:`/`Palette:`, `Sound driver:`/`Driver report:`, `MIDI saved:`/`Track ...`, `Logic saved:`/`Function ...`, `Report: workspace/...`, `Manifest: workspace/...`; при успехе `Full reverse (ok): N asset(s), ...` и код 0; при `manifest.ok === false` печатает ошибки секций в stderr, сообщение `Full reverse completed with errors; see report/manifest for details.` и завершается кодом 1 (отчёт/манифест при этом уже записаны).
- Границы Этапа 5.3: пайплайн сводит уже реализованные извлекатели (заглавный экран, Z80-драйвер + GEMS-подобные треки, ключевые функции логики) в единый отчёт/манифест; межфункциональный граф вызовов/переименование `JSR`-целей, эмулятор `EmulatorStateTool`, RAG и новые форматы — Этап 6/позже. Тесты: `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`, `tests/cli-full-reverse.test.ts` (успешный CLI smoke с r2 скипается без r2).
