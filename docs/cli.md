# CLI — справочник команд

<!-- СГЕНЕРИРОВАННЫЙ ФАЙЛ: не редактируй вручную. Источник — `src/cli-commands.ts`; обнови его и запусти `npm run docs:cli`. Проверка актуальности — `npm run docs:check`. -->

Все команды запускаются через `node dist/index.js <command>` (в Docker: `docker-compose run --rm ai-reverser <command>`). После изменения кода нужен `npm run build` (или `docker-compose build`). Короткая справка: `node dist/index.js help`, расширенная: `node dist/index.js help --advanced`.

Обозначения путей: `<rom-path>` — ROM из `workspace/roms/...`; входные файлы (`--input`, `--manifest`, `--trace`) читаются только из `workspace/`; выходные файлы и каталоги (`output-path`, `--output`, `--artifacts`, `--cache-dir` для кэша трасс) — только внутри `workspace/extracted/` (кэш трасс — внутри `workspace/traces/`). LLM нужен только для LLM-fallback веток (`extract-graphics` без конфига, `extract-music` без `sounds.music`, `analyze-logic` без `logic.functions`); для детерминированных команд достаточно `OPENAI_API_KEY` не задавать.

## Содержание

- **Быстрый старт: распаковка и ремейк**
  - [`extract-all`](#extract-all) — Вся распаковка игры одной командой: full-reverse + AOT/связанное точное ядро + спрайты + уровни + gameplay + Remake Pack
  - [`process-all`](#process-all) — Очередь «обработать всё»: все ROM из workspace/roms с кэшем по хэшу, параллельностью и продолжением после прерывания
  - [`quality-passport`](#quality-passport) — Паспорт качества A/B/C/D по корпусу ROM: кластеризация причин, автоочередь доработок, перепрогон после улучшения
  - [`game-budgets`](#game-budgets) — Бюджеты на игру (время, размер выходов, стоимость ИИ): отчёт `game-budgets` и запись журнала использования
  - [`migrate-contracts`](#migrate-contracts) — Проверка версий контрактов и цепочечные миграции JSON-артефактов в workspace/extracted/
  - [`build-remake`](#build-remake) — Экспорт пака + статическая сборка браузерного ремейка в extracted/<game>/remake/web/
  - [`legal-contour`](#legal-contour) — Аудит правового контура: классификация артефактов local-only/publishable и проверка деклараций web-сборок
  - [`web`](#web) — Менеджер распакованных игр, просмотрщик ассетов и Studio UI (по умолчанию http://127.0.0.1:3000)
  - [`play`](#play) — Собрать и открыть браузерный ремейк напрямую (Vite-сборка dist/web + открытие index.html)
  - [`remake`](#remake) — Экспорт Remake Pack из уже извлечённых ассетов (Base Pack + Project)
  - [`export-remake-pack`](#export-remake-pack) — Алиас remake — только экспорт Remake Pack без сборки рантайма
  - [`export-project`](#export-project) — Экспорт Project (JSON-слои) отдельно от Base Pack: remake/project-export.json
  - [`rebase-project`](#rebase-project) — Перебазирование Project на текущую Base Pack (открытая логика, цели, патчи)
- **ROM: графика, звук, спрайты, уровни**
  - [`inspect`](#inspect) — Разбор заголовка Sega ROM и отчёт header.md
  - [`extract-graphics`](#extract-graphics) — Графика заглавного экрана: graphics.titleScreen из конфига (или LLM-fallback) → palette.json + title_screen.png
  - [`extract-palette`](#extract-palette) — Палитра из graphics.titleScreen.paletteSegments (без address) или точечно по адресу в ROM
  - [`extract-sprites`](#extract-sprites) — Спрайты из graphics.sprites конфига (SAT/definitions, тайлы, палитры, анимации) → PNG-атлас + JSON
  - [`extract-levels`](#extract-levels) — Тайловые уровни из levels конфига (plane-тайлмапы, метатайлы, коллизии, палитровые циклы, HUD) → JSON + PNG-превью
  - [`extract-sounds`](#extract-sounds) — Детекция Z80-звукового драйвера (GEMS/SMPS/custom) → sounds/driver.json
  - [`extract-midi`](#extract-midi) — MIDI одного трека из sounds.music.<track-name> конфига (по умолчанию mainTheme → main_theme.mid)
  - [`extract-music`](#extract-music) — SoundHunterAgent: все треки sounds.music (или один) в MIDI; без конфига — LLM-поиск банка/трека
  - [`extract-audio`](#extract-audio) — FM/PSG/PCM-патчи, треки sounds.music и SFX/60Hz-треки sounds.sfx → sound_bank.json + WAV-рендер
- **Логика и данные игры**
  - [`analyze-function`](#analyze-function) — Детерминированный перевод функции M68k → TypeScript (r2 + LogicConverterTool)
  - [`analyze-logic`](#analyze-logic) — TeamLeadAgent + LogicAnalyzerAgent: ключевые функции из logic.functions / LLM / сигнатур ROM → TS + logic/program.json
  - [`analyze-gameplay`](#analyze-gameplay) — GameplayAnalyzerAgent: сущности/статы/таблицы/начальное состояние/entry points → gameplay/gameplay.json
  - [`extract-data-table`](#extract-data-table) — DataTableTool: типизированные таблицы из logic.data.tables → logic/data_tables.json
  - [`full-reverse`](#full-reverse) — Инспекция + графика + звук + логика → manifest.json и report.md
  - [`lift-ir`](#lift-ir) — Автоаннотация и подъём M68k IR в читаемый TS по подсистемам: lifted-program v1 + *.ts
  - [`migrate-subsystems`](#migrate-subsystems) — «Удушающая» миграция подсистем (input → movement → ai → combat → hud → menu → map) с проверкой по точному ядру
  - [`recompile`](#recompile) — AOT-компиляция M68k-ядра: ROM → IR → TS и WASM артефакты; --link связывает всю программу (код/данные/RAM/jump-таблицы)
- **Авторазбор без конфига**
  - [`code-map`](#code-map) — Карта кода/данных без конфига: векторы, JSR/JMP, jump-таблицы, границы функций, кандидаты имён, fuzz-покрытие
  - [`data-map`](#data-map) — Таблицы данных, ASCII-тексты и правила из статических ссылок и трасс чтений ROM
  - [`mutability-markup`](#mutability-markup) — Разметка изменяемости: сущности/функции, привязки адресов памяти (игрок/камера/HP/инвентарь), события и точки-хуки (в т.ч. по трассам для неразобранных игр)
  - [`generate-rules`](#generate-rules) — Автогенерация правил и данных (GameplayAsset) без адаптеров под игру: generated-rules v1
  - [`semantic-coverage`](#semantic-coverage) — Доля пересказанного кода по игре и рост метрики от версии к версии: semantic-coverage v1
  - [`sound-map`](#sound-map) — Звук из трасс: Z80 RAM/ROM-обращения, PCM-трасса в WAV и GEMS-песни/таблицы патчей через существующие парсеры
  - [`autoconfig`](#autoconfig) — Автогенерация autoconfig с evidence/confidence из code-map/data-map/sound-map/vdp-assets и diff с ручным конфигом игры
  - [`corpus-metrics`](#corpus-metrics) — Метрики авторазбора по корпусу ROM: покрытие кода, доля разобранных данных, частые пробелы
  - [`extract-vdp-assets`](#extract-vdp-assets) — Графика/спрайты/анимации/уровни/сцены из состояния VDP (своя или готовая VDP-трасса) без декодеров сжатия
- **Эмулятор, VDP и трассы**
  - [`render-vdp`](#render-vdp) — Прогон ROM на N кадрах и растеризация кадра VDP из состояния → PNG
  - [`render-audio`](#render-audio) — Прогон ROM через Z80/YM2612/SN76489/DAC и захват PCM → WAV
  - [`emulate`](#emulate) — Запуск встроенного M68k-эмулятора (с VDP и звуком) на N инструкций
  - [`hardware-trace`](#hardware-trace) — Прогон ROM и сохранение версионируемого HardwareTrace (дельты VDP/звука, ввод, снимки RAM, покрытие кода)
- **Dev-only эталон и дифференциальный стенд**
  - [`oracle`](#oracle) — Dev-only headless-эталон Genesis Plus GX (WASM, некоммерческая лицензия, в продукт не входит)
  - [`diff-bench`](#diff-bench) — Дифференциальный стенд «наш эмулятор vs эталон»: кадры, RAM-diff, PCM-diff с выравниванием, кэш трасс
  - [`equivalence`](#equivalence) — Дифференциальная эквивалентность рекомпилированного ядра на HLE против оракула на скриптах и fuzz-сценариях
  - [`vdp-golden`](#vdp-golden) — Golden-сверка браузерного VDP-рендерера Runtime (Canvas/ImageData) с оракулом Genesis Plus GX
  - [`corpus`](#corpus) — Корпусный прогон ROM: классификация starts/menu/gameplay/failed, опционально оракул, HardwareTrace и эталонные кадры; --browser — через браузерное точное ядро (headless) с бюджетами старта/fps
- **Прочее**
  - [`search-knowledge`](#search-knowledge) — Поиск по базе знаний knowledge/ (детерминированный RAG, без LLM и ROM)

## Быстрый старт: распаковка и ремейк

### extract-all

```bash
node dist/index.js extract-all <rom-path>
```

Вся распаковка игры одной командой: full-reverse + AOT/связанное точное ядро + спрайты + уровни + gameplay + Remake Pack

Последовательно запускает `full-reverse` (инспекция, графика, звук, логика), AOT и линковку M68k-ядра (`native-core.json`/`linked-core.json`/`exact-core.json` в `extracted/<game>/core/`), `extract-sprites` для всех `graphics.sprites` конфига, `extract-levels` при наличии секции `levels`, `analyze-gameplay` при наличии `gameplay`/`logic.data`, захват потока экранов `remake.screens` (PNG + `graphics/screens/screens.json`, `screen-flow` v1), извлечение строк и шрифта `remake.texts` (`texts/texts.json` + `texts/font.json`, `texts` v1), графики/уровней `remake.graphics`, звука `remake.audio`, игровой модели `remake.gameModel` (`game-model/game_model.json` + `game-model/extraction.json`, `game-model-extraction` v1) и экспорт Remake Pack (`remake`). `exact-core.json`, `program.linked.rom` и файлы ядра переносятся в Base Pack как base-only ассеты `remake/base/assets/core/` (при наличии ROM-образа экспорт добавляет сцену `native`; при `screens.json` — сцены `title/menu/select/briefing/hud/victory/defeat` и `screenFlow`). Ошибки отдельных секций не прерывают остальные; ошибка обязательной графики (заглавный экран/палитра) и ошибки обязательных шагов (ядро, markup, lifted, rules, экспорт пака) дают код 1, а неполный `full-reverse` без опциональной музыки/логики (например SMPS без MIDI-экстрактора или ROM без ручного `logic.functions`) остаётся предупреждением и не валит конвейер ремейка.

Результат: `workspace/extracted/<game>/{header.md,report.md,manifest.json,graphics/...,levels/...,sounds/...,texts/...,logic/...,gameplay/...,game-model/...,core/...,remake/pack.json}`. Для Dune — `workspace/extracted/dune/`. `extract-audio` (SoundBank и WAV) и `analyze-gameplay` при наличии конфига не входят в `full-reverse`, но `analyze-gameplay` вызывается при заданных `gameplay`/`logic.data`; `extract-audio` запускай отдельно.

Примеры:

```bash
node dist/index.js extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### process-all

```bash
node dist/index.js process-all [--mode exact|remake] [--jobs n] [--no-scan] [--rom <path>]... [--force] [--dry-run] [--output <path>] [--cache <path>]
```

Очередь «обработать всё»: все ROM из workspace/roms с кэшем по хэшу, параллельностью и продолжением после прерывания

Режимы: `--mode exact` — только точная копия (`recompile --link` → `extracted/<game>/core/{linked-core.json,exact-core.json,program.linked.*}`), `--mode remake` (по умолчанию) — полный `extract-all` (точное ядро + ассеты/разметка/lifted/rules + Remake Pack в `extracted/<game>/remake/pack.json`).

По умолчанию рекурсивно сканирует `workspace/roms/` (`*.gen|bin|md|smd`, без symlink-детей, детерминированный порядок); `--rom <path>` добавляет явный ROM внутри `workspace/`, `--no-scan` отключает сканирование. `--jobs <n>` (1..16, по умолчанию `min(4, max(1, CPU-1))`) запускает задачи параллельно в дочерних процессах CLI. `--dry-run` только показывает, что было бы взято из кэша/обработано.

Кэш по хэшу: ключ = SHA-256 ROM + режим + игра + версия конвейера; успешные результаты пишутся в `extracted/queue/cache.json` (в шапке `pipelineVersion`; кэш другой версии игнорируется с предупреждением), запись используется повторно, только если файлы-выходы существуют и `linked-core.json`/`exact-core.json`/`pack.json` согласованы с хэшем ROM и игрой. `--force` игнорирует кэш. Кэш и отчёт обновляются атомарно после каждой задачи (temp+rename каждый файл), поэтому прерывание (Ctrl+C) или падение продолжаются повторным запуском: завершённые помечаются `cached`, оставшиеся/`pending` дорабатываются. Неудачные (`failed`) не кэшируются и повторяются при следующем запуске.

Отчёт `process-queue` v1 (`extracted/queue/report.json`, `--output`) содержит записи (`done`/`cached`/`duplicate`/`failed`/`pending`), ROM `{size,sha256}`, `game`, `cacheKey`, `error`, `outputs` и сводку; одинаковые ROM в одном запуске обрабатываются один раз (`duplicate`), разные ROM с одним `game` — конфликт (`failed`), чтобы не перезаписывать один каталог. Пути входа — только внутри `workspace/` (realpath/symlink-проверки), выходы — только внутри `workspace/extracted/` и `.json`. Код возврата 1 при `failed > 0`, а также при `pending > 0` вне `--dry-run`, 0 иначе; ошибки опций/путей — 1.

Примеры:

```bash
node dist/index.js process-all
node dist/index.js process-all --mode exact --jobs 2
node dist/index.js process-all --rom "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --no-scan
node dist/index.js process-all --dry-run --force
```

### quality-passport

```bash
node dist/index.js quality-passport [--rom <path>]... [--no-scan] [--frames n] [--region ntsc|pal] [--oracle] [--output <path>] [--tool-fingerprint <label>] [--improvement <label>] [--force-rerun]
```

Паспорт качества A/B/C/D по корпусу ROM: кластеризация причин, автоочередь доработок, перепрогон после улучшения

Сканирует ROM как `process-all` (по умолчанию `workspace/roms/`, `--rom <path>` добавляет явный файл, `--no-scan` отключает скан), прогоняет корпус через эмулятор (`runCorpus`, `--frames 1..600`, по умолчанию 240; `--region ntsc|pal`, `--oracle` — сверка с установленным dev-оракулом), читает артефакты `workspace/extracted/<game>/` (`core/`, `remake/pack.json`, `lifted/lifted-program.json`, `gameplay/generated-rules.json`, `analysis/mutability_markup.json`, `analysis/semantic-coverage.json`, `analysis/equivalence.json`) и при наличии `extracted/queue/report.json` прикрепляет ошибки очереди.

Грейды: **A** — корпус доходит до gameplay, точное ядро (`exact-core`/`linked-core`/WASM/ROM-образ) согласовано, Remake Pack валиден с ассетами и сценами, lifted/rules/markup/`semantic-coverage` полные, а точная копия подтверждена оракулом или `equivalence` (кадры/RAM/аудио); **B** — то же играбельное ядро и пак, но не хватает проверки точной копии или полноты semantic-артефактов; **C** — работает часть (меню/старт) или есть gameplay без ядра/пака; **D** — корпус не запустился/не показал кадр (`failed`/`no-display`). У каждой записи есть `checks`, `capabilities`, `metrics`, `causes` и `contentHash`.

Причины (`causes`) нормализуются в стабильные id (`corpus.fatal-stop.<reason>`, `corpus.no-display`, `core.missing`, `remake.invalid`, `semantic.coverage-incomplete`, `oracle.unverified`, `tool.r2-missing`, `io.empty-rom`, …; произвольные ошибки — `<category>.<slug>.<sha8>` от текста без путей/чисел/хэшей). `clusters[]` группирует «одна причина — много игр» (`entryCount`, `entries`, `grades`). `queue[]` — автоочередь доработок: для каждой причины считается, сколько записей поднимут грейд при её устранении (`expectedChanges`, `potentialBestGrade`), сортировка по числу улучшаемых игр/затронутых игр/потенциальному грейду/id, с готовым `action`.

Сценарий ввода корпусного прогона берётся из `games-configs/<game>.json` (`corpus.input`, формат `OracleInputScript`; события за пределами `--frames` отбрасываются) и входит в `corpusDigest`. Перепрогон корпуса автоматический при смене fingerprint (`--frames`/`--region`/`--oracle`/`--tool-fingerprint`, версия правил/контракта, состав/содержимое корпуса и `corpus.input` — `corpusDigest`) или при новом `--improvement <label>`; без изменений отчёт берётся из кэша (`cached`). История `rerun.history[]` (до 100 запусков) хранит fingerprint, improvement, сводку по грейдам и открытые причины; `rerun.changes` показывает улучшенные/ухудшенные грейды, добавленные/удалённые записи и закрытые/новые/оставшиеся причины (`resolvedCauses`, `newCauses`, `stillOpenCauses`, `byGradeDelta`). `--force-rerun` перепрогоняет принудительно. Отчёт `quality-passport` v1 пишется атомарно в `extracted/corpus/passport.json` (или `--output`, только `.json` внутри `workspace/extracted/`); код 0 при успешном отчёте (в том числе с грейдами C/D), 1 при ошибках опций/путей/входа.

Примеры:

```bash
node dist/index.js quality-passport
node dist/index.js quality-passport --frames 60 --tool-fingerprint 2026-12-28
node dist/index.js quality-passport --improvement fix-no-display --tool-fingerprint v2
node dist/index.js quality-passport --rom ./workspace/roms/dune/game.gen --no-scan --oracle
```

### game-budgets

```bash
node dist/index.js game-budgets [game]... [--config <path>] [--usage <path>] [--output <path>] [--strict] | game-budgets record <game> --duration-ms <n> [--ai-cost-usd <x>] [--ai-requests <n>] [--prompt-tokens <n>] [--completion-tokens <n>] [--source <source>] [--usage <path>]
```

Бюджеты на игру (время, размер выходов, стоимость ИИ): отчёт `game-budgets` и запись журнала использования

Отчёт: для выбранных игр (явные slug'и или все игры с `extracted/<game>/{manifest.json,remake,core}` и записями в журнале использования) измеряется размер обычных файлов `workspace/extracted/<game>/` (symlink-записи не обходятся и отмечаются warning'ом), суммируется журнал `game-usage` v1 (`durationMs`, `aiCostMicros`, токены/запросы ИИ) и сравниваются с лимитами `game-budgets-config` v1: `maxDurationMs` (время), `maxOutputBytes` (размер), `maxAiCostMicros` (стоимость ИИ в микро-долларах, 1 USD = 1 000 000). Конфиг — JSON в `workspace/` (обычно `budgets.json`, `--config <path>`); без конфига используется встроенный профиль (10 минут, 512 МиБ, 5 USD). Можно задать дефолт и переопределения по играм (`games: [{game, maxDurationMs?, maxOutputBytes?, maxAiCostMicros?}]`).

Отчёт `game-budgets` v1 пишется атомарно в `extracted/budgets/report.json` (или `--output <path>`, только `.json` внутри `workspace/extracted/`): записи отсортированы по `game`, у каждой есть `limits`, `usage`, `status` (`within`/`exceeded`), `violations[]`, `contentHash`; сводка считает итоги и превышения по метрикам. Код 0 при успешном отчёте (включая превышения), с `--strict` — 1, если есть превышения; ошибки опций/путей/валидации — 1.

Запись журнала: `game-budgets record <game> ...` добавляет одну запись в `extracted/telemetry/usage.json` (или `--usage <path>`, только `.json` внутри `workspace/extracted/`) атомарно; `--ai-cost-usd` принимает десятичную сумму до 6 знаков и переводит в целые микро-доллары. Журнал `game-usage` v1 ограничен 100 000 записями; игры/источник (`process-all|extract-all|quality-passport|studio-assistant|manual|other`) валидируются. Автоматический сбор времени/стоимости ИИ из пайплайна — отдельная задача; сейчас журнал заполняется явной записью или внешней обвязкой.

Примеры:

```bash
node dist/index.js game-budgets dune
node dist/index.js game-budgets --config workspace/budgets.json --strict
node dist/index.js game-budgets record dune --duration-ms 125000 --ai-cost-usd 0.42 --ai-requests 3
```

### migrate-contracts

```bash
node dist/index.js migrate-contracts [--game <slug>] [--write] [--check] [--output <path>]
```

Проверка версий контрактов и цепочечные миграции JSON-артефактов в workspace/extracted/

Сканирует обычные `.json`-файлы в `workspace/extracted/` (или `--game <slug>` — только `extracted/<slug>/`), не следуя symlink'ам; определяет контракт по полю `format` или подсказкам имени (`pack.json`, `base.json`, `project.json`, `manifest.json`, …) через реестр `CONTRACT_DESCRIPTORS` (`contract-versions.ts`) — единый источник `currentVersion`/`supportedVersions` для контрактов. Неизвестные JSON игнорируются; документ с известным именем/форматом и невалидным JSON попадает в `invalid`.

Классификация записей: `current` (текущая версия), `would-migrate`/`migrated` (цепочка миграций `fromVersion → … → currentVersion`), `unsupported` (будущая/слишком старая версия или нет пути миграции), `invalid` (ошибка JSON/миграции/валидации), `skipped` (слишком большой файл и т.п.). Миграции (`ContractMigration`) применяются только из встроенного реестра `CONTRACT_MIGRATIONS`; результат мигрированного документа валидируется текущим парсером контракта (если он зарегистрирован). На 15.3 все контракты находятся в первых поддерживаемых версиях, поэтому по умолчанию миграции — тождественные; механизм готов к добавлению следующих версий.

По умолчанию dry-run (файлы не меняются); `--write` перезаписывает успешно мигрированные документы атомарно (temp+rename, повторная проверка symlink/realpath); `--check` возвращает код 1, если остаются `would-migrate` (без `--write`), `unsupported`, `invalid` или `skipped`. Отчёт `contract-migrations` v1 пишется атомарно в `extracted/contracts/migrations.json` (`--output`, только `.json` внутри `workspace/extracted/`; файл отчёта по `--output` в сканирование не входит). Код 0 при успешном отчёте без `--check`-нарушений, 1 при ошибках опций/путей/сканирования или провале `--check`.

Примеры:

```bash
node dist/index.js migrate-contracts
node dist/index.js migrate-contracts --check
node dist/index.js migrate-contracts --game dune --write
```

### build-remake

```bash
node dist/index.js build-remake [game] [--project <path>] [--local | --publish | --own-rom] [--serve] [--port <port>] [--host <host>]
```

Экспорт пака + статическая сборка браузерного ремейка в extracted/<game>/remake/web/

Собирает «Base + Project», встраивает пак и ассеты (data URL) в самодостаточные `remake/web/{index.html, runtime.js, build.json}` — запускается без Node, сервера, ROM и сети. `--project <path>` — явный файл проекта (по умолчанию `remake/project.json`). `--serve` поднимает локальный предпросмотр через web-сервер (URL `/remake/<game>/`).

Правовой контур (`--local` по умолчанию, `--publish`, `--own-rom` — взаимоисключающие): `--local` — локальная сборка (`local-build`/`local-only`), при native-сцене встраивает exact-core/ROM-образ и не предназначена для публикации; `--publish` — публикуемый проект-ремейк (`remake-project`/`publishable`) без ROM-образа, точного ядра и native-сцен (при native-сцене или встраивании base-core сборка отклоняется; диспетчер функций в режиме `published-remake` требует, чтобы все игровые функции были `open`, override — только поверх open, а `native`/`unresolved` отклоняют сборку ошибкой `Function dispatch violation`); `--own-rom` — явная пользовательская сборка из своего ROM (`own-rom-build`/`publishable`) с зафиксированной декларацией `ownRomAttestation`, может встраивать exact-core/ROM-образ. ROM и производные (Base Pack, точное ядро, ROM-образ, рекомпилированный код) хранятся только локально в `workspace/extracted/`; публикуется только проект-ремейк или сборка из своего ROM. Подробности — `knowledge/legal-contour.md`, `knowledge/function-dispatch.md`.

`build.json` содержит `packSha256`, секции `base`/`project`, `embedded` (для native-сцены `embedded.baseCore` без тяжёлых IR/TS исходников ядра), `runtime`/`index`, `budgets` (лимиты/факт/`withinBudget`/нарушения; превышение — warning `Web build budget exceeded`), `legal` (декларация `publication`/`scope`/`containsRomImage`/`containsRecompiledCore`/`nativeScenes`/`notice`/`ownRomAttestation?`) и `functionDispatch` (режим `local-oracle`/`published-remake`, `ok`, `summary` по `native`/`open`/`override`/`unresolved`, `violations`).

Примеры:

```bash
node dist/index.js build-remake dune
node dist/index.js build-remake dune --serve --port 3000 --host 127.0.0.1
node dist/index.js build-remake dune --project workspace/extracted/dune/remake/project.json
node dist/index.js build-remake dune --publish
node dist/index.js build-remake dune --own-rom
```

### legal-contour

```bash
node dist/index.js legal-contour [game]... [--output <path>]
```

Аудит правового контура: классификация артефактов local-only/publishable и проверка деклараций web-сборок

Сканирует `workspace/extracted/<game>/` (явные slug'и или все игры) и `workspace/roms/` без обхода symlink'ов: ROM, извлечённые данные, Base Pack, точное ядро (`core/`), `remake-project`/`project-export` классифицируются как `local-only`; файлы `remake/web/**` относятся к `publishable` только при валидной декларации `build.json.legal` (`remake-project` без производных ROM или `own-rom-build` с `ownRomAttestation`).

Проверки публикаций: `remake-project` не может содержать native-сцены/exact-core/ROM-образ; `own-rom-build` требует явную `ownRomAttestation`; локальная сборка с встроенным `embedded.baseCore` без декларации или с противоречивой декларацией — нарушение (`ok:false`). Устаревший `build.json` без секции `legal` и без base-core считается publishable remake-project с предупреждением; с base-core — нарушение (нужна пересборка с `--own-rom`/`--publish`).

Пишет валидированный отчёт `legal-contour` v1 (`contentHash`) атомарно в `extracted/legal/report.json` (или `--output <path>`, только `.json` внутри `workspace/extracted/`): `roms`, `games[]` (`artifacts`, `categories[]`, `publications[]`, `violations`, `warnings`), `summary`, `ok`. Код 0 при `ok:true`, 1 при нарушениях/ошибках опций/путей. Подробности — `knowledge/legal-contour.md`.

Примеры:

```bash
node dist/index.js legal-contour
node dist/index.js legal-contour dune
node dist/index.js legal-contour --output extracted/legal/dune.json
```

### web

```bash
node dist/index.js web [port] [host]
```

Менеджер распакованных игр, просмотрщик ассетов и Studio UI (по умолчанию http://127.0.0.1:3000)

Локальный HTTP-сервер (`node:http`) для `workspace/extracted/`: список игр, каталог игры (`manifest.json`, `report.md`, миниатюры, файлы), страницы просмотра PNG/палитр/JSON/Markdown/TS/MIDI, сырые файлы, раздача готовой сборки `/remake/<game>/` и Studio UI `/studio/<game>/` (дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука как слои Project в `remake/project.json` без изменения Base Pack, инспектор сущностей, timeline трасс, diff PNG-кадров, предпросмотр с hot reload через `/api/revision`, конфликты и регрессии, ИИ-ассистент `/studio/<game>/api/assistant` (контекст только Base Pack/разметка/SDK, правки подтверждаются детерминированным headless-прогоном; нужен `OPENAI_API_KEY` у сервера, без ключа API отвечает 503); CSS/страницы без inline-JS, внешний self-скрипт Studio с CSP `script-src 'self'`). Просмотрщик ассетов остаётся без клиентского JS; ROM не требуется, LLM — только для ассистента Studio при заданном ключе.

Для доступа с хоста из Docker: `docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0`.

Примеры:

```bash
node dist/index.js web
node dist/index.js web 8080 0.0.0.0
```

### play

```bash
node dist/index.js play [game] [--no-open]
```

Собрать и открыть браузерный ремейк напрямую (Vite-сборка dist/web + открытие index.html)

Экспортирует актуальный Remake Pack, собирает `dist/web/{index.html,runtime.js}` через `scripts/build-web.mjs` и открывает страницу в браузере. `--no-open` или `REMAKE_NO_OPEN=1` — только собрать и напечатать путь. Без `game` выбирается единственная извлечённая игра с `manifest.json`.

`dist/web/index.html?demo=1` проигрывает скриптованный демо-реплей (title → menu → mission → победа). `?mode=fidelity` включает точную копию (exact-core), `?headless=1&frames=N` — синхронный headless-прогон без Canvas/RAF (`__remakeDebug.getHeadlessReport()`).

Примеры:

```bash
node dist/index.js play
node dist/index.js play dune --no-open
```

### remake

```bash
node dist/index.js remake [game] [--project <path>]
```

Экспорт Remake Pack из уже извлечённых ассетов (Base Pack + Project)

ROM, r2 и LLM не требуются. Собирает неизменяемую Base Pack v2 в `remake/base/base.json` + `remake/base/assets/...`, применяет Project (явный `--project` или дефолтный `remake/project.json`, создаваемый при первом экспорте и автоматически перебазируемый при изменении базы) и пишет итоговые `remake/pack.json` + `remake/assets/...`. `romPath` в пак не попадает; отсутствующие/небезопасные ассеты дают `warnings` и деградацию.

Примеры:

```bash
node dist/index.js remake dune
```

### export-remake-pack

```bash
node dist/index.js export-remake-pack [game] [--project <path>]
```

Алиас remake — только экспорт Remake Pack без сборки рантайма

Полностью совпадает с `remake`.

### export-project

```bash
node dist/index.js export-project [game] [--project <path>] [--output <path>]
```

Экспорт Project (JSON-слои) отдельно от Base Pack: remake/project-export.json

Пишет versioned-документ `project-export` v1 только со слоями `Project` (`assets/data/bindings/hooks/overrides/patches/new`), политикой конфликтов, происхождением и ссылкой `base` (`game`/`contentHash`) в `workspace/extracted/<game>/remake/project-export.json` (или `--output` внутри `workspace/extracted/`, с symlink-проверкой; перезапись `base/`, `project.json`, `pack.json`, `manifest.json`/`report.md` запрещена). Байты базовых ассетов, `base.json` и ROM-образ в экспорт не попадают (`includes: { baseAssets:false, romImage:false }`). `--project <path>` — явный файл проекта внутри `workspace/` (относительно workspace или абсолютный, symlink-проверка); без `project.json` и при наличии `base.json` экспортируется пустой проект для текущей базы. `project-export.json` проверяется тем же парсером и детерминирован (2 пробела + перевод строки).

Если проект не совпадает с текущей базой, он экспортируется без изменений с предупреждением (для восстановления/переноса нужен `rebase-project` перед сборкой).

Примеры:

```bash
node dist/index.js export-project dune
node dist/index.js export-project dune --output extracted/dune/remake/project-export.json
```

### rebase-project

```bash
node dist/index.js rebase-project <game> [--project <path>] [--dry-run] [--allow-conflicts]
```

Перебазирование Project на текущую Base Pack (открытая логика, цели, патчи)

Переносит слои `extracted/<game>/remake/project.json` (или явного `--project`, файл должен находиться внутри `extracted/<game>/`) на текущую неизменяемую Base Pack `remake/base/base.json` без пересборки пака и без изменения базы. Цели `patches`/`overrides` (`function:<...>`, `open:<...>`, `asset:<...>`) перепривязываются к новой разметке/открытой логике; unified diff-патчи переприменяются к новой открытой логике (хунки со сдвигом строк переписываются под новые номера, вставки без контекста дают конфликт), TS/text-патчи проверяются на экспорт целевой функции; `conflictPolicy.resolutions` переносятся на новые targetId, новые конфликты слоёв после remap попадают в отчёт. Data/assets/bindings/hooks проверяются на существование целей в новой базе (включая `override.asset`/`hook.asset` и переименования слоя `assets`).

Конфликты (исчезнувшая цель, несовместимый контекст diff, несовместимый контракт override, отсутствующий ассет) печатаются как `Conflict: ...`; без `--allow-conflicts` команда завершается кодом 1 и не перезаписывает проект. С `--allow-conflicts` проект сохраняется с новой привязкой и конфликтами в `warnings` для ручного разрешения. `--dry-run` только печатает отчёт. `remake`/`build-remake` автоматически перебазируют дефолтный `project.json` при переизвлечении базы с тем же отчётом о конфликтах.

Примеры:

```bash
node dist/index.js rebase-project dune
node dist/index.js rebase-project dune --dry-run
node dist/index.js rebase-project dune --allow-conflicts
```

## ROM: графика, звук, спрайты, уровни

### inspect

```bash
node dist/index.js inspect <rom-path>
```

Разбор заголовка Sega ROM и отчёт header.md

Детерминированно парсит заголовок ROM (название, copyright, контрольная сумма, адреса ROM/RAM, регион), сопоставляет `workspace/games-configs/<game>.json` по `romFile` и пишет `workspace/extracted/<game>/header.md`. LLM не требуется.

Примеры:

```bash
node dist/index.js inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### extract-graphics

```bash
node dist/index.js extract-graphics <rom-path>
```

Графика заглавного экрана: graphics.titleScreen из конфига (или LLM-fallback) → palette.json + title_screen.png

Пайплайн `RomInspectorAgent` → `AssetHunterAgent` → `PaletteExtractorTool` + `TileDecoderTool`. Использует `graphics.titleScreen` конфига игры (тайлы, плоскости, палитровые сегменты, `viewport`); поддерживаются форматы `none`, `dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`. Без секции в конфиге и без LLM — ошибка с подсказкой.

Результат: `workspace/extracted/<game>/graphics/{title_screen.png, palette.json}`.

Примеры:

```bash
node dist/index.js extract-graphics "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### extract-palette

```bash
node dist/index.js extract-palette <rom-path> [address colorCount] [output-path]
```

Палитра из graphics.titleScreen.paletteSegments (без address) или точечно по адресу в ROM

Без `address` извлекает все линии из `graphics.titleScreen.paletteSegments` конфига игры (поддерживаются `paletteCount` или `colorCount` в сегменте, но не оба). С `address` — точечный режим: сырая CRAM-палитра по смещению в ROM, `colorCount` по умолчанию 16.

Результат: JSON с `palettes[].colors[]` (`cram`/`rgb`/`hex`); `output-path` — только внутри `workspace/extracted/`.

Примеры:

```bash
node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x0A6D98 16
```

### extract-sprites

```bash
node dist/index.js extract-sprites <rom-path> [sprite-name]
```

Спрайты из graphics.sprites конфига (SAT/definitions, тайлы, палитры, анимации) → PNG-атлас + JSON

Валидирует `graphics.sprites` (тайлы, палитровые сегменты, источник `sat` с обходом link-цепочки или `definitions`, анимации, origin/hitbox); без имени извлекает все спрайты. Композиция column-major 4bpp-тайлов с палитровыми линиями, flips и прозрачным цветом 0.

Результат: `workspace/extracted/<game>/graphics/sprites/<name>.png` + `<name>.json` (`spriteAtlasSchema`: frames, animations, origin, hitbox).

Примеры:

```bash
node dist/index.js extract-sprites "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-sprites "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" player
```

### extract-levels

```bash
node dist/index.js extract-levels <rom-path> [level-name]
```

Тайловые уровни из levels конфига (plane-тайлмапы, метатайлы, коллизии, палитровые циклы, HUD) → JSON + PNG-превью

Плоскости всеми форматами (`none`, `dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`), метатайлы, слои `background`/`foreground`/`hud`, скролл/параллакс, палитровые циклы, карта коллизий, HUD/шрифт и `spawn`.

Результат: `workspace/extracted/<game>/levels/<name>.json` + `<name>.png` (превью из стартовой камеры).

Примеры:

```bash
node dist/index.js extract-levels "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-levels "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mission1
```

### extract-sounds

```bash
node dist/index.js extract-sounds <rom-path>
```

Детекция Z80-звукового драйвера (GEMS/SMPS/custom) → sounds/driver.json

Ищет Z80-образ в ROM по классической сигнатуре (`DI; IM 1; LD SP; JP`), 68k-копировщику в Z80 RAM и 68k-паттернам; учитывает `sounds.z80Driver`/`soundDriver` конфига (при конфликте со структурой ROM — `confidence: "low"` и `hintConflict: true`). Поддерживается сжатый Kosinski драйвер (`compression: "kosinski"`: `image.size` — распакованный образ, `image.romSize` — поток в ROM).

При `driver: "unknown"` команда завершается кодом 1.

Примеры:

```bash
node dist/index.js extract-sounds "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### extract-midi

```bash
node dist/index.js extract-midi <rom-path> [track-name] [output-path]
```

MIDI одного трека из sounds.music.<track-name> конфига (по умолчанию mainTheme → main_theme.mid)

Парсит музыкальный банк Dune GEMS-формата (`bankAddress`, `songId`, `durationTicks`) и пишет SMF format 1: PPQ 480, темповая карта, program change, velocity, note on/off, циклы. Треки с 60Hz effect-clock (`0x6d`) не поддерживаются; YM2612-патчи в MIDI не разворачиваются.

Результат: `workspace/extracted/<game>/sounds/<track>.mid` (по умолчанию `main_theme.mid`).

Примеры:

```bash
node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mainTheme extracted/dune/sounds/custom.mid
```

### extract-music

```bash
node dist/index.js extract-music <rom-path> [track-name]
```

SoundHunterAgent: все треки sounds.music (или один) в MIDI; без конфига — LLM-поиск банка/трека

При наличии `sounds.music` в конфиге детерминированно конвертирует все треки (или указанный `trackKey`), валидируя схему; при ошибке на любом треке частичные файлы не остаются. Без секции и с настроенным LLM ищет банк/трек через `BaseAgent` с проверкой ответа реальной конверсией (до 2 попыток). SFX/PCM и 60Hz-треки не извлекает.

Результат: `workspace/extracted/<game>/sounds/<snake_case>.mid`.

Примеры:

```bash
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mainTheme
```

### extract-audio

```bash
node dist/index.js extract-audio <rom-path> [track-or-sfx]
```

FM/PSG/PCM-патчи, треки sounds.music и SFX/60Hz-треки sounds.sfx → sound_bank.json + WAV-рендер

Разбирает GEMS-таблицы патчей (`sounds.patches`), PSG-огибающие и DAC-сэмплы, собирает единый `SoundBank` v2 (`sounds.music`/`sounds.sfx`) и рендерит выбранный трек/все треки в WAV 44100 Гц через детерминированный синтезатор `AudioEngine` (`YM2612` 4-op FM + `SN76489` PSG + DAC).

Результат: `workspace/extracted/<game>/sounds/sound_bank.json` и `sounds/rendered/<key>.wav`.

Примеры:

```bash
node dist/index.js extract-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" title
```

## Логика и данные игры

### analyze-function

```bash
node dist/index.js analyze-function <rom-path> <address> [instructionCount] [output-path]
```

Детерминированный перевод функции M68k → TypeScript (r2 + LogicConverterTool)

Адрес — hex-строка (`0x4000`) или число; `instructionCount` — 1..1000 (по умолчанию 100); `output-path` — только внутри `workspace/extracted/`. Дизассемблирует функцию через radare2 и переводит в валидный TS-модуль с `M68kMemory`, регистрами, флагами и state machine по адресам инструкций. Неподдерживаемые инструкции остаются `// TODO(unsupported)` с предупреждениями.

Результат: `workspace/extracted/<game>/logic/sub_<addr>.ts` (без `output-path` — только печать TS).

Примеры:

```bash
node dist/index.js analyze-function "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 50
```

### analyze-logic

```bash
node dist/index.js analyze-logic <rom-path> [function-name]
```

TeamLeadAgent + LogicAnalyzerAgent: ключевые функции из logic.functions / LLM / сигнатур ROM → TS + logic/program.json

Один раз строит план (конфиг `logic.functions`, LLM-поиск или детерминированный скан сигнатур ROM), затем конвертирует выбранные функции, строит межфункциональный граф вызовов и возвращает `callGraph`. Для Dune — функции из `logic.functions` конфига.

Результат: `workspace/extracted/<game>/logic/<snake_name>.ts` и `logic/program.json` (окна кода `codeHex`, `unresolvedTargets`, `warnings`).

Примеры:

```bash
node dist/index.js analyze-logic "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js analyze-logic "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" readInput
```

### analyze-gameplay

```bash
node dist/index.js analyze-gameplay <rom-path>
```

GameplayAnalyzerAgent: сущности/статы/таблицы/начальное состояние/entry points → gameplay/gameplay.json

Детерминированно собирает данные из секций `gameplay` и `logic.data` конфига игры (`workspace/games-configs/<game>.json`, zod-валидация): сущности/фракции/статы, начальные размещения и переменные, таблицы, константы, точки входа, правила и предупреждения.

Результат: `workspace/extracted/<game>/gameplay/gameplay.json`.

Примеры:

```bash
node dist/index.js analyze-gameplay "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### extract-data-table

```bash
node dist/index.js extract-data-table <rom-path> [table-name]
```

DataTableTool: типизированные таблицы из logic.data.tables → logic/data_tables.json

Поля `u8/i8/u16/i16/u32/i32`, `entrySize`, `count`; проверка выхода за границы ROM. Без имени извлекает все таблицы секции `logic.data.tables`.

Результат: `workspace/extracted/<game>/logic/data_tables.json`.

Примеры:

```bash
node dist/index.js extract-data-table "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### full-reverse

```bash
node dist/index.js full-reverse <rom-path>
```

Инспекция + графика + звук + логика → manifest.json и report.md

`FullReverseAgent`: независимо выполняет секции графики (`AssetHunterAgent`), звука (детекция драйвера + `SoundHunterAgent`) и логики (`TeamLeadAgent`); ошибка любой секции не прерывает остальные, попадает в `warnings`/`error` и делает `manifest.ok = false` (код 1).

Результат: `workspace/extracted/<game>/manifest.json` и детерминированный `report.md` (Summary, Graphics, Sound, Logic + Call graph, Assets, Warnings).

Примеры:

```bash
node dist/index.js full-reverse "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### lift-ir

```bash
node dist/index.js lift-ir <rom-path> [output-path] [--game-config <path>] [--gameplay <path>] [--markup <path>] [--code-map <path>] [--linked <path>] [--id <id>] [--max-functions n] [--no-ram-discovery]
```

Автоаннотация и подъём M68k IR в читаемый TS по подсистемам: lifted-program v1 + *.ts

Линкует ROM (`m68k-linked-program`, если не передан готовый `--linked`) и детерминированно поднимает IR каждой функции в читаемый TypeScript: отдельные функции с блоками/переходами (семантика инструкций и флагов как в точном TS-бэкенде), общие runtime-хелперы (`runtime.ts`) и модули по подсистемам (`input`/`movement`/`ai`/`combat`/`hud`/`menu`/`map`/`audio`/`video`/`system`/`other`), `index.ts`. LLM не используется.

Автоаннотация: имена/описания из `--markup` (`mutability-markup`/BasePack.markup) или `--game-config`, кандидаты имён из `--code-map`; порты (контроллеры/VDP/YM2612/Z80), RAM-привязки по ролям, сегменты данных, прямые/косвенные вызовы и переходы; классификация подсистемы по имени, портам/памяти, событиям и графу вызовов с confidence/evidence.

Результат: JSON-отчёт `lifted-program` v1 (zod-схема, `contentHash`, сводка) и TS-файлы рядом с ним, по умолчанию в `workspace/extracted/<slug>/lifted/`; JSON/входные файлы — только из `workspace/`, выход — только в `workspace/extracted/` (path-guard). `extract-all` автоматически пишет `extracted/<game>/lifted/lifted-program.json` и TS-файлы. Подробности/ограничения — `knowledge/semantic-lift.md`.

Примеры:

```bash
node dist/index.js lift-ir "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js lift-ir "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/lifted/lifted-program.json --game-config workspace/games-configs/dune.json --markup extracted/dune/analysis/mutability_markup.json
```

### migrate-subsystems

```bash
node dist/index.js migrate-subsystems <rom-path> [lifted-path] [--linked <path>] [--output <path>] [--id <id>] [--frames n] [--region ntsc|pal] [--input-masks <path>] [--audio] [--max-steps n] [--no-ram-discovery] [--fallback] [--skip-coverage]
```

«Удушающая» миграция подсистем (input → movement → ai → combat → hud → menu → map) с проверкой по точному ядру

Берёт отчёт `lifted-program` (по умолчанию `workspace/extracted/<slug>/lifted/lifted-program.json`, его пишет `lift-ir`/`extract-all`) и связанную программу (`--linked` или линковка ROM с теми же опциями, `contentHash` сверяется с `source.linkedHash`). Идёт по фиксированному порядку подсистем `input → movement → ai → combat → hud → menu → map`; пустые подсистемы помечаются `empty` и не мешают следующим.

Для каждой подсистемы её функции из lifted-program заменяются в исполнении пошаговыми TS-функциями (детерминированно генерируются из IR тем же эмиттером семантики, что точный TS-бэкенд; адрес → функция подсистемы). Остальной код исполняет точное WASM-ядро (`exact-core`) на HLE-модели Genesis. Базовый прогон точного ядра и прогон с накопленным набором мигрированных подсистем сравниваются по каждому кадру (SHA-256 VDP-кадров и RAM), регистрам/тактам/остановке и (с `--audio`) PCM; при совпадении и покрытии функций подсистема закрепляется (`migrated`), при расхождении/неисполненных функциях — `failed`, последующие непустые подсистемы остаются `pending` (пустые — `empty`).

По умолчанию `frames=60`, `region=ntsc`, ввод нулевой (`--input-masks <path>` — JSON-массив 12-битных масок по кадрам внутри `workspace/`), `fallback` выключен (`--fallback` включает динамическую интерпретацию), каждая функция подсистемы должна исполниться хотя бы раз (`--skip-coverage` снимает требование). `--max-steps` — лимит инструкций на прогон (по умолчанию `min(20_000_000, max(100_000, frames * 250_000))`).

Результат: JSON-отчёт `subsystem-migration` v1 (zod-схема, `contentHash`, `order`, `stages[]` с функциями/верификацией/первым расхождением/покрытием, `summary`), по умолчанию `workspace/extracted/<slug>/lifted/subsystem-migration.json`; ROM/JSON-входы — только из `workspace/`, выход — только в `workspace/extracted/`. Код 0 — отчёт построен (статусы стадий могут быть `failed`/`pending`), 1 — ошибка входа/записи. Подробности/ограничения — `knowledge/semantic-migration.md`.

Примеры:

```bash
node dist/index.js migrate-subsystems "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --no-ram-discovery --frames 30
node dist/index.js migrate-subsystems "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/lifted/lifted-program.json --linked extracted/dune/core/program.linked.json --frames 120 --audio --output extracted/dune/lifted/subsystem-migration.json
```

### recompile

```bash
node dist/index.js recompile <rom-path> [address] [instruction-count] [--output <dir>] [--from-code-map] [--max-functions n] | recompile <rom-path> --link [--no-ram-discovery] [--max-functions n] [--run <frames>] [--region ntsc|pal] [--vector] [--no-fallback]
```

AOT-компиляция M68k-ядра: ROM → IR → TS и WASM артефакты; --link связывает всю программу (код/данные/RAM/jump-таблицы)

Декодирует окно кода ROM (`address` по умолчанию — reset PC из вектора 0x4; `instruction-count` 1..10000, по умолчанию 128) в типизированный IR `m68k-ir` v1 с точной семантикой флагов и компилирует из одного IR два артефакта: читаемый TS-модуль (`*.core.ts`) и бинарный WebAssembly-модуль (`*.core.wasm`). `--from-code-map` берёт функции из статической карты кода (`code-map`, без fuzz; `--max-functions` 1..2048, по умолчанию 16) и несовместим с позиционными address/instruction-count (передача их — ошибка).

`--link` (этап 11.2) линкует всю программу (`m68k-linked-program` v1): обход от reset PC/векторов/точек входа и вызовов, функции ROM и RAM (обнаружение кода в RAM детерминированным прогоном эмулятора или `--no-ram-discovery`), jump-таблицы (2-байтные signed16-relative и 4-байтные absolute32), косвенные JMP/JSR с проверкой границ (`target-set`/`code-bounds`, halt `indirect-bounds` в TS и WASM), статические сегменты данных ROM (байты + SHA-256). Пишет `program.linked.{json,ts,wasm}`, `program.linked.rom` (образ ROM для HLE-памяти браузерного режима точной копии) и манифест `linked-core.json`; несовместим с address/instruction-count/--from-code-map; `--max-functions` по умолчанию 2048 (1..2048). Источники семян включают `PEA`, базовые адреса jump-таблиц и inline-слоты; алгоритм и эвристики — `knowledge/m68k-linked-program.md`.

Выходной каталог по умолчанию `workspace/extracted/<slug>/core/` и только внутри `workspace/extracted/` (path-guard). Пишет `*.core.ir.json`, `*.core.ts`, `*.core.wasm` и манифест `native-core.json` (SHA-256 артефактов, IR contentHash, версия). ROM читается только из `workspace/`. `--link` также пишет компактный `exact-core.json` с картой скомпилированных функций и ссылкой на `program.linked.rom`; `export-remake-pack`/`build-remake`/`extract-all` переносят его, ROM-образ и файлы `linked-core` из `extracted/<game>/core/` в `remake/base/assets/core/` как base-only ассеты Base Pack локально (не в git, не в `RemakePack`), заполняют `core`/`markup.functions` (реализации `native`/`open`/`override` для диспетчера) и при наличии ROM-образа добавляют сцену `native` (точная копия в браузерном рантайме, `?mode=fidelity`). `extract-all` также компилирует функции манифеста/точку входа и связанное ядро в `extracted/<game>/core/`.

`--link --run <frames>` (этап 11.3) дополнительно исполняет WASM-версию связанного ядра на HLE-модели Genesis (память/устройства VDP и звука, контроллеры, прерывания, цикловые таймеры, покадровая синхронизация с VBlank/HBlank и STOP/пробуждением) и печатает сводку прогона (`HLE run: ...`, `HLE state: ...`, `HLE fallback: ...`, предупреждения). `--run` — целое 1..600 и только с `--link`; `--region ntsc|pal` (по умолчанию ntsc) — только с `--run`. `--vector` — векторная доставка исключений CPU по таблице векторов (TRAP/TRAPV/CHK/ILLEGAL/LINE-A/F/DIV0/trace) вместо halt; `--no-fallback` отключает запасную динамическую интерпретацию нестатических случаев (RAM-код/неизвестные адреса/самомодификация); оба только с `--run`. Лимит шагов прогона — `min(20_000_000, max(100_000, frames * 250_000))` (на медленном коде возможен `stop=step-limit`). Файлы прогона не пишутся; подробности — `knowledge/hle-genesis.md`, `knowledge/m68k-equivalence.md`.

Ограничения 11.4: при `exceptionMode: "halt"` (по умолчанию) TRAP/ILLEGAL/line-A/F/TRAPV/CHK/DIV0 по-прежнему останавливают прогон, а address-error/привилегии/trace compiled-ядра не доставляются векторами (динамический fallback использует полный `M68kState` и умеет address-error/trace); fallback включается автоматически при `out-of-range`/`indirect-bounds`/`unsupported-opcode` и записи в известный RAM-код, помечает адреса/диапазоны/причины и предупреждает; RAM-код без ненулевого слова инструкции или вне оверлея/прогона не декодируется; неподдерживаемые кодировки дают узел `unsupported` и halt `unsupported-opcode`. ABI WASM (`env.read8/16/32`, `env.write8/16/32`, экспортированные глобальные регистры, `run(stepBudget,cycleBudget)` — относительные бюджеты на вызов) и детали — `knowledge/m68k-ir.md`, `knowledge/m68k-linked-program.md`, `knowledge/hle-genesis.md`, `knowledge/m68k-equivalence.md`.

Примеры:

```bash
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x200 100
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --from-code-map --max-functions 8
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x200 100 --output extracted/dune/core
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --link --max-functions 512
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --link --run 2 --region ntsc
node dist/index.js recompile "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --link --run 2 --vector
```

## Авторазбор без конфига

### code-map

```bash
node dist/index.js code-map <rom-path> [output-path] [--no-fuzz] [--iterations n] [--frames n] [--seed n] [--max-steps n] [--max-functions n] [--region ntsc|pal]
```

Карта кода/данных без конфига: векторы, JSR/JMP, jump-таблицы, границы функций, кандидаты имён, fuzz-покрытие

Обходит ROM от векторов 68000, разрешает прямые и косвенные вызовы/переходы, jump-таблицы, собирает ссылки на данные и кандидатов имён с evidence. Детерминированные fuzz-входы через `runM68kEmulator` (`collectCodeCoverage`) расширяют покрытие и открывают динамические точки входа; `--no-fuzz` отключает fuzz (несовместим с `--iterations/--frames/--seed/--max-steps/--region`).

Результат: JSON-отчёт `code-map` v1, по умолчанию `workspace/extracted/<slug>/analysis/code_map.json`. Подробности — `knowledge/code-map.md`.

Примеры:

```bash
node dist/index.js code-map "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js code-map "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --no-fuzz
```

### data-map

```bash
node dist/index.js data-map <rom-path> [output-path] [--no-fuzz] [--iterations n] [--frames n] [--seed n] [--max-steps n] [--max-tables n] [--max-texts n] [--max-rules n] [--min-text-length n] [--region ntsc|pal]
```

Таблицы данных, ASCII-тексты и правила из статических ссылок и трасс чтений ROM

Комбинирует статические ссылки/индексные обращения из `code-map` и трассу чтений ROM встроенного эмулятора (`memoryTrace.addressRanges`/`includeInstructionAddress`) на fuzz-входах. Кандидаты: `tables[]` (`elementSize`/`elementCount`/`recordStride`/`role`/`references`), `texts[]` (static/runtime/table-pointer ссылки), `rules[]` (немедленные константы инструкций в memory-context, `occurrences[]`) — с evidence и confidence.

Результат: JSON-отчёт `data-map` v1, по умолчанию `workspace/extracted/<slug>/analysis/data_map.json`. Подробности — `knowledge/data-map.md`.

Примеры:

```bash
node dist/index.js data-map "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### mutability-markup

```bash
node dist/index.js mutability-markup <rom-path> [output-path] [--game-config <path>] [--gameplay <path>] [--id <id>] [--name <name>] [--no-trace] [--iterations n] [--frames n] [--seed n] [--max-steps n] [--max-trace-records n] [--region ntsc|pal] [--max-functions n] [--max-bindings n] [--max-events n] [--max-hooks n]
```

Разметка изменяемости: сущности/функции, привязки адресов памяти (игрок/камера/HP/инвентарь), события и точки-хуки (в т.ч. по трассам для неразобранных игр)

Строит отчёт `mutability-markup` v1: из ручного `--game-config`/`--gameplay` (gameplay.json) берёт сущности/функции/известные адреса/таблицы/константы/точки входа, из `code-map` — имена и функции, из трасс встроенного эмулятора (`memoryTrace` RAM-чтений/записей с сайтами инструкций, fuzz-входы) — функции и привязки RAM-адресов; стек (окно от initial SSP) исключается. Роли памяти (`player`/`camera`/`hp`/`inventory`/`score`/`timer`/`input`/`state`/`other`) выводятся из имён конфига/функций-сайтов; события (`input`/`frame`/`vblank`/… ) и точки-хуки — из сигналов ввода/VBlank/циклов и белого списка `MOD_HOOK_REGISTRY`.

`--no-trace` отключает эмулятор (только конфиг + статическая `code-map`; несовместим с `--iterations/--frames/--seed/--max-steps/--max-trace-records/--region`). По умолчанию трасса включена: `iterations=2`, `frames=4`, `seed=0x5eed1234`, `max-steps=120000`, `max-trace-records=20000`, `region=ntsc`; лимиты `max-functions=256`, `max-bindings=128`, `max-events=64`, `max-hooks=64`.

Результат: JSON-отчёт `mutability-markup` v1, по умолчанию `workspace/extracted/<slug>/analysis/mutability_markup.json`; `export-remake-pack`/`extract-all` переносят его `markup` в Base Pack (сущности/функции/привязки/события/хуки) как дополнение к открытой логике и точному ядру. Подробности — `knowledge/mutability-markup.md`.

Примеры:

```bash
node dist/index.js mutability-markup "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js mutability-markup "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/analysis/mutability_markup.json --game-config workspace/games-configs/dune.json --gameplay extracted/dune/gameplay/gameplay.json
```

### generate-rules

```bash
node dist/index.js generate-rules <rom-path> [output-path] [--game-config <path>] [--gameplay <path>] [--markup <path>] [--lifted <path>] [--code-map <path>] [--data-map <path>] [--id <id>] [--max-tables n] [--max-constants n] [--max-entities n] [--max-entry-points n]
```

Автогенерация правил и данных (GameplayAsset) без адаптеров под игру: generated-rules v1

Детерминированно собирает `generated-rules` v1 и готовый `gameplay.json` из ROM и авторазборщиков: `code-map`/`data-map` (статически, если не переданы `--code-map`/`--data-map`), `mutability-markup` (`--markup`), `lifted-program` (`--lifted`), а также явных ручных патчей `--game-config` (`GameConfig`) и `--gameplay` (`GameplayAsset` v1 или `GameplayConfig`). Ручные данные имеют приоритет и накладываются поверх автогенерации; ветвлений по id игры и LLM нет.

Генерируются: сущности (из markup/config/gameplay, при отсутствии — минимальный fallback-игрок), стартовые размещения от spawn/вьюпорта, правила игрока/победы/поражения/миссии, таблицы из data-map (с чтением строк из ROM), числовые константы, entry points из имён/подсистем функций и тексты data-map (метаданные). Каждое правило/элемент данных имеет `confidence` и `evidence[]`; в отчёт не попадают ROM-пути и байты ROM.

Пишутся два файла: JSON-отчёт `generated-rules` v1 (по умолчанию `workspace/extracted/<slug>/gameplay/generated-rules.json`) и `gameplay.json` рядом с ним (по умолчанию `workspace/extracted/<slug>/gameplay/gameplay.json`; путь можно изменить позиционным `output-path`, тогда gameplay.json пишется в тот же каталог). Входы — только из `workspace/`, выходы — только в `workspace/extracted/` (path-guard + symlink-проверки). `extract-all` вызывает генератор автоматически и использует результат в Remake Pack.

По умолчанию лимиты: `max-entities=32`, `max-tables=16`, `max-constants=64`, `max-entry-points=16`. Подробности/ограничения — `knowledge/generated-rules.md`.

Примеры:

```bash
node dist/index.js generate-rules "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js generate-rules "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/gameplay/generated-rules.json --markup extracted/dune/analysis/mutability_markup.json --lifted extracted/dune/lifted/lifted-program.json --id dune
```

### semantic-coverage

```bash
node dist/index.js semantic-coverage <rom-path> [lifted-path] [--migration <path>] [--retellings <path>] [--previous <path>] [--output <path>] [--id <id>] [--version <label>] [--reset-history]
```

Доля пересказанного кода по игре и рост метрики от версии к версии: semantic-coverage v1

Строит детерминированную метрику «доля пересказанного кода» по отчёту `lifted-program` v1 (`lifted-path`, по умолчанию `workspace/extracted/<slug>/lifted/lifted-program.json`): знаменатель — все функции связанной программы и их статические инструкции, числитель — функции, подтверждённые как пересказанные. Свидетельства берутся из `subsystem-migration` v1 (`--migration`, учитываются только стадии `migrated` и сверяется `liftedProgramHash`/ROM) и манифеста `semantic-retelling` v1 (`--retellings`: записи `manual`/`generated`/`override` с селектором `functionId`/`entryAddress`/`name`, `sourceSha256` и опциональными `description`/`evidence`). Полный охват (`summary.complete`) — когда пересказаны все функции и все инструкции; Dune как эталон первой доходит до 100%.

Рост от версии к версии: отчёт хранит `history[]` снимков (`version`, хеши источников, функции/инструкции, `share`, `growth` относительно предыдущей версии). При повторном запуске существующий отчёт в `--output` (или `--previous <path>`) читается как предыдущий; `--version` по умолчанию — его версия (идемпотентный пересчёт) или `0.1.0`; новая метка добавляет снимок, та же последняя метка заменяет его, более старая метка в середине истории — ошибка. `--reset-history` начинает историю заново (несовместимо с `--previous`). `--migration`/`--retellings`/ROM — только из `workspace/`; выход (`--output`, по умолчанию `workspace/extracted/<slug>/analysis/semantic-coverage.json`) — только внутри `workspace/extracted/` (path-guard), расширение `.json`. Код возврата: 0 — отчёт записан, 1 — ошибка входа/валидации/записи. Подробности/ограничения — `knowledge/semantic-coverage.md`.

Примеры:

```bash
node dist/index.js semantic-coverage "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js semantic-coverage "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --migration extracted/dune/lifted/subsystem-migration.json --retellings extracted/dune/analysis/retellings.json --version 0.2.0 --id dune
node dist/index.js semantic-coverage "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --reset-history --version 1.0.0
```

### sound-map

```bash
node dist/index.js sound-map <rom-path> [output-path] [--frames n] [--region ntsc|pal] [--max-steps n] [--max-songs n] [--max-patch-tables n] [--music-ticks n] [--sfx-ticks n] [--sample-rate hz] [--max-trace-addresses n] [--no-trace]
```

Звук из трасс: Z80 RAM/ROM-обращения, PCM-трасса в WAV и GEMS-песни/таблицы патчей через существующие парсеры

Прогоняет ROM встроенным эмулятором (`soundTrace`: чтения ROM через банковое окно Z80, `captureAudio`: stereo PCM) и объединяет их со статическими ссылками `code-map`. Среди адресов, прочитанных Z80 или упомянутых 68k-кодом, ищет GEMS-структуры существующими парсерами (`parseGemsSong`/`parseGemsPatchTable`/`parseGemsPsgTable`/`parseGemsDacTable`) и выдаёт `songs[]` (music/sfx, треки, ноты, MIDI-артефакт для не-60Hz песен) и `patchTables[]` (`fm`/`psg`/`dac` с числом записей/сэмплов, evidence, confidence); сырой PCM трассы пишется в `trace_audio.wav`. Драйвер определяется `detectSoundDriver`.

`--no-trace` отключает эмулятор (только статические ссылки `code-map` без PCM/трассы; несовместим с `--frames/--max-steps/--region/--sample-rate/--max-trace-addresses`). По умолчанию `frames=120`, `sample-rate=44100`, `max-songs=64`, `max-patch-tables=64`, `music-ticks=3072`, `sfx-ticks=120`.

Результат: JSON-отчёт `sound-map` v1 + `trace_audio.wav` + `midi/*.mid` в `workspace/extracted/<slug>/sounds/` (по умолчанию). Подробности — `knowledge/sound-map.md`.

Примеры:

```bash
node dist/index.js sound-map "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js sound-map "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/sounds/sound_map.json --frames 300
```

### autoconfig

```bash
node dist/index.js autoconfig <rom-path> [output-path] [--manual <config-path>] [--id <id>] [--name <name>] [--no-fuzz] [--iterations n] [--fuzz-frames n] [--seed n] [--fuzz-max-steps n] [--frames n] [--region ntsc|pal] [--max-functions n] [--max-tables n] [--max-texts n] [--max-rules n] [--max-songs n] [--max-patch-tables n] [--music-ticks n] [--sfx-ticks n] [--sound-trace] [--sound-frames n] [--sample-rate hz] [--max-trace-addresses n] [--no-trace] [--max-scenes n] [--max-sprite-frames n] [--max-animations n] [--max-levels n] [--max-animation-frames n] [--sheet-width n] [--vdp-max-steps n] [--max-diff-entries n]
```

Автогенерация autoconfig с evidence/confidence из code-map/data-map/sound-map/vdp-assets и diff с ручным конфигом игры

Запускает существующие авторазборщики без `games-configs`: `code-map`, `data-map`, `sound-map` (по умолчанию без трассы Z80/PCM, `maxSongs=256`) и `extract-vdp-assets`, затем собирает черновик конфига `draft` (id/name, soundDriver, sounds.z80Driver/music/sfx/patchTables, logic.functions, простые logic.data.tables, graphics.vdp) и плоский список `evidence[] { path, confidence, evidence[] }` по каждому сгенерированному полю. Секции `sections[]` показывают статусы `derived`/`partial`/`not-derived` (gameplay, knownCompression, ручные graphics-адреса не выводятся).

Fuzz для `code-map`/`data-map` по умолчанию облегчённый (2 итерации × 4 кадра); `--no-fuzz` отключает его и несовместим с `--iterations/--fuzz-frames/--seed/--fuzz-max-steps`. `--frames` — кадры VDP-трассы (по умолчанию 120), `--region` применяется ко всем анализаторам. `--sound-frames/--sample-rate/--max-trace-addresses` требуют `--sound-trace` (трасса Z80/PCM); `--no-trace` оставляет звук статическим (по умолчанию) и несовместим с трассовыми опциями.

`--manual <config-path>` (JSON внутри `workspace/`) добавляет `diff` с ручным конфигом: поля id/name/soundDriver/z80Driver, песни по bank+songId, таблицы патчей по kind+address, функции и таблицы данных по адресу; ручные секции, не выводимые автоматически (`graphics.titleScreen`, `gameplay`, `remake`, ...), перечисляются в `manualOnlySections`. Адреса сравниваются нормализованно (hex/число).

Результат: JSON-отчёт `autoconfig` v1, по умолчанию `workspace/extracted/<slug>/analysis/autoconfig.json`. Подробности — `knowledge/autoconfig.md`.

Примеры:

```bash
node dist/index.js autoconfig "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js autoconfig "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/analysis/autoconfig.json --id dune --manual workspace/games-configs/dune.json --no-fuzz --frames 2
node dist/index.js autoconfig "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --sound-trace --sound-frames 2
```

### corpus-metrics

```bash
node dist/index.js corpus-metrics [--frames n] [--region ntsc|pal] [--no-synthetic] [--include-local] [--rom <path>] [--manifest <file>] [--no-fuzz] [--iterations n] [--fuzz-frames n] [--seed n] [--fuzz-max-steps n] [--sound-trace] [--sound-frames n] [--max-songs n] [--max-patch-tables n] [--output <path>]
```

Метрики авторазбора по корпусу ROM: покрытие кода, доля разобранных данных, частые пробелы

Для каждого ROM корпуса (встроенная синтетика, manifest/`workspace/roms/**` как у `corpus`, `--rom`) запускает `autoconfig` без ручных конфигов и собирает per-ROM метрики: покрытие кода (`functionCount`/`instructionCount`/fuzz-покрытие инструкций и функций/`codeBytes`), долю разобранных данных (`parsedDataBytes` таблиц/текстов `data-map` относительно `nonCodeBytes`, `accountedByteRatio`, `unclassifiedBytes`), звук (`sound-map`), графику (`vdp-assets`) и секции `autoconfig`. Per-entry поля manifest (`frames`/`region`/`input`/`maxSteps`/`compareOracle`) не используются — действуют опции команды.

Пробелы кодифицируются (`code.unresolved-target`, `data.unclassified-bytes`, `data.low-confidence-table`, `sound.driver-unknown`, `graphics.no-scenes`, `autoconfig.section-not-derived.*` и т.п.) и агрегируются по корпусу в `gaps[]` с `count`/`entryCount`/`entries`.

Fuzz `code-map`/`data-map` включён по умолчанию (2 итерации × 4 кадра); `--no-fuzz` отключает его и несовместим с `--iterations/--fuzz-frames/--seed/--fuzz-max-steps`. `--frames` — кадры VDP (по умолчанию 30), `--region` применяется ко всем анализаторам. `--sound-trace` включает трассу Z80/PCM/песни/таблицы; `--sound-frames` (по умолчанию 120), `--max-songs` (256), `--max-patch-tables` (64) требуют `--sound-trace`.

Результат: JSON-отчёт `corpus-metrics` v1, по умолчанию `workspace/extracted/corpus/metrics.json` (только внутри `workspace/extracted/`; `--output` — `.json`); ROM/manifest — только из `workspace/`. Подробности — `knowledge/corpus-metrics.md`.

Примеры:

```bash
node dist/index.js corpus-metrics --frames 30 --output extracted/corpus/metrics.json
node dist/index.js corpus-metrics --no-synthetic --rom "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" --sound-trace --sound-frames 60
```

### extract-vdp-assets

```bash
node dist/index.js extract-vdp-assets <rom-path> [output-path] [--frames n] [--region ntsc|pal] [--trace <file>] [--max-scenes n] [--max-sprite-frames n] [--max-animations n] [--max-levels n] [--max-animation-frames n] [--sheet-width n] [--max-steps n]
```

Графика/спрайты/анимации/уровни/сцены из состояния VDP (своя или готовая VDP-трасса) без декодеров сжатия

По умолчанию прогоняет ROM встроенным эмулятором и восстанавливает VDP по `HardwareTrace` (нужны регистры VDP и данные VRAM-дельт); `--trace <file>` берёт готовую трассу (только из `workspace/`, сверяет размер/SHA-256 ROM; несовместим с `--frames`/`--max-steps`/`--region`). Сегментирует сцены по сигнатуре nametable-ов/режима, собирает палитры, тайлсет, уровни, спрайт-кадры и циклы анимаций.

Результат: JSON-отчёт `vdp-assets` v1 и PNG (`scenes/scene_NNN.png`, `sprites/sheet.png`) в `workspace/extracted/<game>/vdp/` (по умолчанию). Подробности — `knowledge/vdp-assets.md`.

Примеры:

```bash
node dist/index.js extract-vdp-assets "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-vdp-assets "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" extracted/dune/vdp --frames 120
```

## Эмулятор, VDP и трассы

### render-vdp

```bash
node dist/index.js render-vdp <rom-path> [frames] [output-path] [--region ntsc|pal]
```

Прогон ROM на N кадрах и растеризация кадра VDP из состояния → PNG

Запускает `runM68kEmulator` с VDP (`vdpRegion`, `captureVdpFrames: [frames - 1]`), печатает сводку (регион/разрешение/display/статус, DMA, счётчики VBlank/HBlank) и сохраняет кадр PNG только в `workspace/extracted/`.

Примеры:

```bash
node dist/index.js render-vdp "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 extracted/dune/vdp/frame_59.png
node dist/index.js render-vdp "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 30 --region pal
```

### render-audio

```bash
node dist/index.js render-audio <rom-path> [frames] [output-path] [--region ntsc|pal] [--sample-rate hz]
```

Прогон ROM через Z80/YM2612/SN76489/DAC и захват PCM → WAV

Захват stereo PCM 44.1 кГц (настраиваемая частота `--sample-rate`, 1000..192000), AC high-pass ~14 Гц; печатает сводку (Z80 steps, YM2612/PSG writes, nonzero/peak/rms). WAV сохраняется только внутри `workspace/extracted/`.

Примеры:

```bash
node dist/index.js render-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 120 extracted/dune/audio/first_120.wav
node dist/index.js render-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --sample-rate 22050 --region pal
```

### emulate

```bash
node dist/index.js emulate <rom-path> [address] [maxSteps] [output-path]
```

Запуск встроенного M68k-эмулятора (с VDP и звуком) на N инструкций

Без `address` старт берётся из reset PC (вектор `0x4`); `maxSteps` по умолчанию 1000 (1..100000). Эмулятор поддерживает полный MC68000 (`exceptionMode: "vector"`), VDP (9.3) и звук Z80/YM2612/SN76489/DAC (9.4); финальные регистры/флаги, `stopReason`, trace, записи RAM и I/O-обращения.

Расширенные возможности (`exceptionMode`, `interrupts`, `maxFrames`/`cyclesPerFrame`, `inputFrames`, `snapshots`, `entryPoints`, `memoryTrace`, `captureVdpFrames`, `captureAudio`, `hardwareTrace`) доступны через `EmulatorStateTool`/`emulate_m68k` и API; `output-path` — только в `workspace/extracted/`.

Примеры:

```bash
node dist/index.js emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200
node dist/index.js emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200 extracted/dune/logic/emulator_state.json
```

### hardware-trace

```bash
node dist/index.js hardware-trace <rom-path> [frames] [output-path] [--region ntsc|pal] [--steps n] [--snapshot a,b] [--vdp-data] [--no-ram-data]
```

Прогон ROM и сохранение версионируемого HardwareTrace (дельты VDP/звука, ввод, снимки RAM, покрытие кода)

Пишет JSON `HardwareTrace` v1 (`workspace/extracted/<game>/...`, `output-path` только внутри `workspace/extracted/`): дельты регистров/VRAM/CRAM/VSRAM, DMA и прерываний, изменения звука и PCM-чанки кадров, ввод, снимки RAM (`--snapshot a,b`, `--no-ram-data` отключает байты, `--vdp-data` включает данные VRAM-дельт). `--steps n` — лимит шагов эмулятора.

Формат и ограничения — `knowledge/hardware-trace.md`.

Примеры:

```bash
node dist/index.js hardware-trace "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 extracted/dune/hardware-trace.json --region ntsc --snapshot 0,59 --vdp-data
```

## Dev-only эталон и дифференциальный стенд

### oracle

```bash
node dist/index.js oracle --status | <rom-path> [frames] [--capture a,b] [--snapshot a,b] [--memory] [--wav] [--trace] [--output <path>] [--input <file>]
```

Dev-only headless-эталон Genesis Plus GX (WASM, некоммерческая лицензия, в продукт не входит)

`--status` проверяет пин версии/хешей и печатает лицензию/статус установленного пакета (`Pin: ok` или код 1). Запуск даёт детерминированные SHA-256 кадров, PNG (`--capture a,b`), снимки RAM/VRAM/state (`--snapshot a,b`, `--memory`), хеш/WAV аудио (`--wav`), `--trace` добавляет `hardwareTrace` (VRAM-дельты, звук/PCM, ввод, RAM; без регистров VDP/Z80/YM/PSG и покрытия кода).

Оракул ставится отдельно (`npm run oracle:install` → gitignored `workspace/oracle/`, либо `ORACLE_PACKAGE_PATH`); ROM/`--input` читаются только из `workspace/`, `--output` — только в `workspace/extracted/`. API: `runOracle`. Подробности — `knowledge/oracle.md`.

Примеры:

```bash
node dist/index.js oracle --status
node dist/index.js oracle "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --trace --output extracted/dune/oracle-trace.json
```

### diff-bench

```bash
node dist/index.js diff-bench <rom-path> [frames] [--input <file>] [--snapshot a,b] [--region ntsc|pal] [--no-cache] [--cache-dir <path>] [--max-steps n] [--output <path>]
```

Дифференциальный стенд «наш эмулятор vs эталон»: кадры, RAM-diff, PCM-diff с выравниванием, кэш трасс

Прогоняет один ROM/ввод через оракул и `runM68kEmulator` (`exceptionMode: "vector"`), формирует отчёт `differential-bench` v1: первый расходящийся кадр, RAM-diff по снимкам (`--snapshot`, нумерация oracleFrame+1), PCM-метрики и поиск лага в окне ±2048 сэмплов, статус кэша. `--max-steps` 1..50000000.

Кэш эталонных трасс — `workspace/traces/oracle-cache/<sha256>.json` (gitignored; `--cache-dir`/`cacheDir` только внутри `workspace/traces/`); `--no-cache` отключает чтение и запись. ROM/`--input` только из `workspace/`, `--output` только в `workspace/extracted/`. Код 0 даже при расхождениях (диагностика), 1 — при ошибке/недоступном оракуле. Подробности — `knowledge/differential-bench.md`.

Примеры:

```bash
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --snapshot 0,59 --output extracted/dune/diff-bench.json
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 120 --input workspace/scripts/input.json --no-cache --output extracted/dune/diff-bench-120.json
```

### equivalence

```bash
node dist/index.js equivalence <rom-path> [frames] [--input <file>]... [--no-fuzz | --fuzz n] [--seed n] [--snapshot a,b] [--region ntsc|pal] [--max-steps n] [--no-audio] [--output <path>]
```

Дифференциальная эквивалентность рекомпилированного ядра на HLE против оракула на скриптах и fuzz-сценариях

Линкует ROM (`compileLinkedCore`), загружает WASM-ядро и для каждого сценария исполняет его на HLE-модели Genesis (`exceptionMode: "vector"`, fallback включён) параллельно с оракулом Genesis Plus GX на тех же кадрах/вводе: сценарий `idle`, `--input`-скрипты RetroPad (до 16, JSON того же формата, что у `oracle`/`diff-bench`) и детерминированные fuzz-сценарии (по умолчанию 2, `--fuzz n` 1..32, `--seed 0..4294967295`, `--no-fuzz`). Сравнивает SHA-256 кадров VDP, RAM-снимки (`--snapshot a,b` в кадровой нумерации оракула; HLE-снимок берётся после кадра oracleFrame+1) и аудио объективно (`--no-audio` отключает захват): RMS, покадровая огибающая, лаговая корреляция PCM, допуски в отчёте; побайтовый SHA-256 PCM остаётся диагностикой. Фиксирует доставленные исключения/fallback.

Пишет версионируемый отчёт `m68k-equivalence` v1 (zod-валидация, `contentHash`, `summary` с долями совпадения кадров/RAM/аудио, `audio.metrics`/`audio.tolerance`/`audio.reasons`, вердикты `equivalent`/`partial`/`divergent`, `mismatches` с причинами) только в `workspace/extracted/` (по умолчанию `workspace/extracted/<slug>/analysis/equivalence.json`); ROM/`--input` — только из `workspace/`. Код 0 при любом вердикте, 1 — ошибка опций/путей/недоступный оракул. Подробности — `knowledge/m68k-equivalence.md`.

Примеры:

```bash
node dist/index.js equivalence "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 30 --snapshot 0,29 --output extracted/dune/equivalence.json
node dist/index.js equivalence "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --input workspace/scripts/input.json --fuzz 4 --seed 7 --no-audio
```

### vdp-golden

```bash
node dist/index.js vdp-golden <rom-path> [frames] [--frame n] [--region ntsc|pal] [--input <file>] [--min-match-ratio r] [--output <path>]
```

Golden-сверка браузерного VDP-рендерера Runtime (Canvas/ImageData) с оракулом Genesis Plus GX

Прогоняет ROM/ввод через оракул (`runOracle`, PNG выбранного кадра) и VDP-рендерер Runtime (через `runM68kEmulator`, который рендерит кадры общим `renderVdpFrame` из `packages/runtime/src/core/vdp.ts`), сравнивает кадры по квантованным 3-битным RGB-каналам CRAM и признаку непрозрачности. Пишет отчёт `vdp-golden` v1 (`schemaVersion`, `format`, `oracle`, `rom`, `config`, `renderer`, `frames[{oracle,renderer,comparison}]`, `warnings`) только в `workspace/extracted/` (или печатает сводку).

`frames` 1..600 (по умолчанию 60), `--frame` — 0-based кадр (по умолчанию последний), `--min-match-ratio` 0..1 (по умолчанию 1 — точное совпадение квантованных пикселей), `--input` — скрипт RetroPad (как у `oracle`/`diff-bench`), ROM/`--input` только из `workspace/`. Код 0 при успешной диагностике (даже при `passed=false`), 1 — ошибки опций/путей/недоступный оракул. Оракул dev-only и в продукт не входит; подробности — `knowledge/vdp-renderer.md`.

Примеры:

```bash
node dist/index.js vdp-golden "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --frame 59 --output extracted/dune/vdp-golden.json
node dist/index.js vdp-golden "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 30 --region pal --min-match-ratio 0.995
```

### corpus

```bash
node dist/index.js corpus [--frames n] [--region ntsc|pal] [--no-synthetic] [--include-local] [--rom <path>] [--manifest <file>] [--oracle] [--no-cache] [--cache-dir <path>] [--output <path>] [--artifacts <dir>] [--trace] [--oracle-frames] [--browser] [--audio] [--max-startup-ms <ms>] [--max-frame-ms <ms>]
```

Корпусный прогон ROM: классификация starts/menu/gameplay/failed, опционально оракул, HardwareTrace и эталонные кадры; --browser — через браузерное точное ядро (headless) с бюджетами старта/fps

По умолчанию гоняет встроенную синтетику (4 ROM: `boot-only`/`menu-only`/`menu-gameplay`/`fatal-stop`); `--include-local` сканирует `workspace/roms/**/*.{gen,bin,md,smd}`; `--manifest`/`--rom` только внутри `workspace/`. Каждая запись прогоняется через `runM68kEmulator` с покадровыми VDP-кадрами и классифицируется эвристикой: `starts` (CPU дошёл до кадра без фатальной остановки), `menu` (стабильный видимый экран или смена кадра после ввода), `gameplay` (устойчивая динамика после меню в окне события ввода).

`--oracle` сравнивает с оракулом (`runDifferentialBench`, требует установленного оракула); `--artifacts <dir>` (только внутри `workspace/extracted/`) сохраняет PNG кадров-вех, `--trace` — `HardwareTrace` (`emulator-trace.json`/`oracle-trace.json`), `--oracle-frames` — отдельный прогон оракула с эталонными кадрами. `--output` — только в `workspace/extracted/`. Код 0 при любых стадиях, 1 — ошибки опций/путей/оракула. Подробности — `knowledge/corpus.md`.

`--browser` (этап 12.5) прогоняет те же записи через браузерный рантайм точной копии без DOM (`compileLinkedCore` + `runNativeHeadless`, отчёт `browser-corpus` v1): классификация та же, плюс `performance { startupMs, msPerFrame, fps, budgets }` с бюджетами по умолчанию `maxStartupMs 2000`, `maxFrameMs 1000/60` (переопределяются `--max-startup-ms`/`--max-frame-ms`), `--audio` добавляет PCM-дайджест. `--audio`/`--max-*-ms` требуют `--browser`; `--browser` несовместим с `--oracle`/`--no-cache`/`--trace`/`--oracle-frames`/`--cache-dir`/`--artifacts`. Превышения бюджета печатаются (`Warning:`) и попадают в `warnings` записи и агрегированные `warnings` отчёта. Подробности — `knowledge/runtime-performance.md`.

Примеры:

```bash
node dist/index.js corpus --frames 24 --output extracted/corpus/synthetic.json
node dist/index.js corpus --no-synthetic --include-local --frames 60 --oracle --artifacts extracted/corpus/local --trace --oracle-frames --output extracted/corpus/local-report.json
node dist/index.js corpus --browser --frames 30 --output extracted/corpus/browser.json
```

## Прочее

### search-knowledge

```bash
node dist/index.js search-knowledge <query...>
```

Поиск по базе знаний knowledge/ (детерминированный RAG, без LLM и ROM)

Лексический BM25-подобный поиск по секциям Markdown (`services/extractor/src/core/knowledge.ts`); печатает `path — heading (score)` и отформатированный текст. Этот же поиск доступен агентам как инструмент `search_knowledge`.

Примеры:

```bash
node dist/index.js search-knowledge GEMS music bank
```

## См. также

- [README.md](../README.md) — обзор и быстрый старт.
- [docs/architecture.md](architecture.md) — монорепозиторий, Base Pack/Project, SDK, оракул.
- [knowledge/README.md](../knowledge/README.md) — тематическая документация по форматам и подсистемам.
