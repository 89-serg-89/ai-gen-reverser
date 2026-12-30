# 🎮 AI Genesis Reverser

> Система AI-агентов и детерминированных инструментов для извлечения графики, звуков, данных и игровой логики из ROM-файлов Sega Genesis / Mega Drive (.gen) — с целью создания современных браузерных ремейков.

---

## 💡 Идея проекта

Старые игры — цифровое наследие, но их код заперт в бинарных файлах на ассемблере Motorola 68000, с хитрыми форматами сжатия и специфичной работой с памятью. **AI Genesis Reverser** автоматизирует реверс-инжиниринг оркестром специализированных агентов и детерминированных инструментов: один парсит ROM, другой дизассемблирует код, третий ищет графику, четвёртый переводит логику в TypeScript.

### Ключевая философия

- **Мы не делаем браузерный эмулятор ROM как продукт.** Встроенный эмулятор M68k/Z80/YM2612 и dev-only эталон Genesis Plus GX живут в Extractor как инструменты валидации и источник трасс; браузерный Runtime владеет VDP/звуковым железом, HLE и исполняет готовый WASM-артефакт `exact-core` (режим `fidelity`), а также режим ремейка. Устройство и ограничения — [docs/architecture.md](docs/architecture.md), [knowledge/README.md](knowledge/README.md).
- **Мы не переписываем весь ROM в TypeScript вручную.** Конвейер извлекает знания и ассеты, строит читаемую логику и AOT-ядро и собирает версионируемый Remake Pack для браузерного рантайма; статус и планы — [ROADMAP.md](ROADMAP.md).
- **Extract once → Remake Pack → Runtime.** Node/Docker/LLM-инструменты пишут `workspace/extracted/<game>/remake/pack.json` и ассеты; браузерный рантайм читает только пак и не знает про ROM, r2 и LLM.
- **Детерминизм вместо LLM там, где важны числа и адреса.** LLM — только имена, аннотации и гипотезы; отчёты, адреса и поведение рендерятся и проверяются кодом, ответы LLM валидируются zod.
- **Масштабируемость через конфиги.** Специфика игры (адреса, драйвер, форматы сжатия) вынесена в `workspace/games-configs/<game>.json`; без конфига работают авторазборщики (`code-map`, `data-map`, `sound-map`, `extract-vdp-assets`), а `autoconfig` собирает из них черновик конфига с evidence/confidence и умеет сравниваться с ручным конфигом; `corpus-metrics` измеряет покрытие кода, долю разобранных данных и частые пробелы по корпусу ROM.

```text
┌─────────────┐   ┌────────────────────────┐   ┌──────────────────────┐
│ .gen ROM    │──▶│ AI-агенты + инструменты│──▶│ Извлечённые данные   │──▶ Браузерный ремейк
│ (бинарник)  │   │ • Inspector / Hunter   │   │ • PNG тайлы/спрайты  │    (Canvas 2D, без
└─────────────┘   │ • LogicAnalyzer        │   │ • JSON палитры/уровни│     Node/ROM/сети)
                  │ • TeamLead / FullRev   │   │ • TS-логика, данные  │
                  └────────────────────────┘   │ • MIDI / SoundBank   │
                                               │ • Remake Pack        │
                                               └──────────────────────┘
```

### Что получаем на выходе

| Тип данных | Формат | Применение |
| --- | --- | --- |
| Графика (тайлы, спрайты, уровни) | PNG, JSON | Рендер в Canvas/WebGL |
| Палитры | JSON (hex-цвета) | Настройка рендерера |
| Карты уровней и коллизий | JSON | Загрузка в игровой движок |
| Игровая логика | TypeScript-функции, `logic/program.json`, `gameplay.json` | Исполняемая модель и ремейк |
| Музыка и SFX | MIDI, `sound_bank.json`, WAV | Синтез в браузере или готовые файлы |
| Remake Pack | `remake/pack.json` + `remake/web/` | Самодостаточная браузерная игра |
| Документация | Markdown | Понимание структуры игры |

### Что проект НЕ делает

- ❌ Не запускает оригинальный ROM в браузере (для этого есть готовые эмуляторы на WASM)
- ❌ Не патчит оригинальный `.gen` файл (это отдельная задача ROM-хакинга)
- ❌ Не обещает полный высокоуровневый ремейк без миграции логики и проверки по точному ядру (см. [ROADMAP.md](ROADMAP.md))
- ❌ Не заменяет живого реверс-инженера в сложных случаях (агент — помощник, а не волшебник)

---

## 🚀 Быстрый старт

Нужны Node.js ≥ 22 (в Docker — Node 24) и собственный ROM в `workspace/roms/<game>/`. LLM (`OPENAI_API_KEY` или OpenAI-совместимый API в `.env`) нужен для LLM-fallback веток и ИИ-ассистента Studio; детерминированные команды работают без него.

### Коротко: запустить игру в браузере через менеджер

```bash
# 1. Распаковать игру одной командой (ROM лежит в workspace/roms/<game>/)
node dist/index.js extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# 2. Собрать браузерный ремейк игры
node dist/index.js build-remake dune

# 3. Запустить менеджер распакованных игр
node dist/index.js web
```

Открыть `http://127.0.0.1:3000` → карточка игры → **«Ремейк»** (или сразу `/remake/<game>/`). Шаги 2–3 можно объединить: `node dist/index.js build-remake dune --serve` — соберёт ремейк и напечатает ссылку на предпросмотр. Там же доступен **Studio UI** (`/studio/<game>/`): редакторы слоёв Project, предпросмотр, публикация одной кнопкой, экспорт JSON-слоёв и ИИ-ассистент (подробности — [knowledge/studio-ui.md](knowledge/studio-ui.md), [knowledge/studio-assistant.md](knowledge/studio-assistant.md), [knowledge/publish-export.md](knowledge/publish-export.md)).

### Правка ремейка без кода (Studio)

Studio хранит правки слоями в `workspace/extracted/<game>/remake/project.json` поверх неизменяемой Base Pack — исходные ассеты и ROM не меняются. Откройте `/studio/<game>/`, внесите правки в нужных редакторах, проверьте предпросмотр и нажмите **«Опубликовать игру»** в панели «Публикация» (по умолчанию безопасный режим «Проект-ремейк»; сборка из своего ROM выбирается явно). Одна публикация собирает `/remake/<game>/` со всеми накопленными правками `assets`/`data`/`patches`/`bindings`.

| Что менять | Где в Studio | Что происходит |
| --- | --- | --- |
| Текст | «Редактор текстов» → строка → «Сохранить текст» | Строка в слое `data`; PNG-превью обновляется сразу, текст в игре — после публикации |
| Спрайт | «Редактор спрайтов» → кадр (`x/y/w/h/origin`) или свойства/длительности анимаций | Кадры/анимации — слой `assets` (JSON-метаданные), свойства — `data`; в игре — после публикации |
| Палитра | «Редактор палитр» → цвет; «Редактор уровней» → палитра уровня | Слой `data`; PNG-превью палитры/уровня обновляется сразу, игра — после публикации |
| Тайлы и карта | «Редактор уровней» → «Записать тайл» (ячейка/word) и «Записать пиксель тайла» | Слой `data` (JSON уровня); PNG-предпросмотр уровня обновляется сразу, игра — после публикации |
| Правила | «Логика и регрессия» → переменные миссии, цели, условия победы/поражения, ресурсы, характеристики юнитов/зданий | Слой `patches` (автоматический unified diff `game_model.json`, без ручного кода); регрессия — сразу, игра — после публикации |
| Скрипты миссий | «Логика и регрессия» → миссия → «Скрипты»: `atMs`, `everyMs`, `maxRuns`, действия `setVariable`/`addResource`/`collectResource`/`message` | Слой `patches`; правка проверяется регрессией сценариев «до/после», игра — после публикации |
| Звук | «Редактор звука» → метаданные трека (title/loop/duration, слой `data`); «Привязки звука» (слой `bindings`) | Подмена трека/SFX без изменения логики; в игре — после публикации |

Предпросмотр в Studio показывает PNG-превью уровней/палитр/текстов и регрессию открытой логики до публикации; для правок логики (`patches`/`overrides`) регрессия запускается автоматически после сохранения. Правки существующих значений модели и скриптов не требуют программирования; произвольная замена открытой функции кодом — отдельный продвинутый слой `overrides` в той же панели (в режиме кампании по `game-model` слои `overrides` и SDK-хуки пока не исполняются в опубликованной игре — см. [реестр техдолга](docs/tech-debt.md), TD-149). Сквозные пользовательские сценарии правок и публикации проверяются E2E в реальном Chromium на синтетической модели (реальные данные Dune — этап 20, [TD-148](docs/tech-debt.md)) — см. [knowledge/browser-testing.md](knowledge/browser-testing.md) (сценарии 6–7).

В Docker:

```bash
docker-compose build   # после изменения кода
docker-compose run --rm ai-reverser extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
docker-compose run --rm ai-reverser build-remake dune
docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0
```

### Первый запуск на хосте

```bash
git clone https://github.com/89-serg-89/ai-gen-reverser.git
cd ai-gen-reverser
npm install
npm run build
cp .env.example .env        # имя модели/ключ — только если нужен LLM-fallback

mkdir -p workspace/roms/dune
cp /path/to/Dune.gen "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

node dist/index.js inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-graphics "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

Полный список команд и опций — [docs/cli.md](docs/cli.md), краткая справка — `node dist/index.js help`, расширенная — `node dist/index.js help --advanced`.

---

## 🛠️ Как это работает

Полный синтаксис и опции команд — [docs/cli.md](docs/cli.md); технические форматы и ограничения — [knowledge/README.md](knowledge/README.md).

| Что нужно | Команда | Что получается |
| --- | --- | --- |
| Всё сразу | `extract-all <rom>` | `manifest.json`, `report.md`, графика/уровни/тексты/звук/логика/gameplay/игровая модель, `core/` (AOT), `analysis/mutability_markup.json`, `lifted/`, `gameplay/generated-rules.json`, `remake/pack.json` |
| Заголовок/конфиг | `inspect <rom>` | `header.md`, сопоставление с `games-configs/<game>.json` |
| Графика и уровни | `extract-graphics`, `extract-sprites`, `extract-levels`, `extract-palette` | `graphics/`, `levels/` (PNG + JSON) |
| Звук | `extract-sounds`, `extract-midi`, `extract-music`, `extract-audio` | `sounds/{driver.json,*.mid,sound_bank.json,rendered/*.wav}` |
| Логика и данные | `analyze-function`, `analyze-logic`, `analyze-gameplay`, `extract-data-table` | `logic/*.ts`, `logic/program.json`, `gameplay/gameplay.json` |
| Точное ядро (AOT) | `recompile <rom> [--link [--run <frames>]]` | IR/TS/WASM, `native-core.json`/`linked-core.json`, `exact-core.json`, `program.linked.rom` (локально, base-only в Base Pack) |
| Авторазбор без конфига | `code-map`, `data-map`, `sound-map`, `extract-vdp-assets`, `autoconfig`, `mutability-markup`, `corpus-metrics` | отчёты `* v1`, PNG сцен/спрайт-листа, черновик конфига с evidence/confidence, разметка изменяемости, метрики корпуса |
| Подъём/миграция/правила | `lift-ir`, `migrate-subsystems`, `generate-rules`, `semantic-coverage` | `lifted/lifted-program.json` + TS, `lifted/subsystem-migration.json`, `gameplay/generated-rules.json`, `analysis/semantic-coverage.json` |
| Ремейк и Studio | `build-remake [game] [--project] [--local\|--publish\|--own-rom] [--serve]`, `web [port] [host]`, `play` | `remake/{base,pack.json,assets,web}`, менеджер игр и Studio UI `/studio/<game>/` |
| Очередь и качество | `process-all`, `quality-passport`, `legal-contour` | `extracted/queue/{report.json,cache.json}`, `extracted/corpus/passport.json` (грейды A/B/C/D, кластеры, очередь доработок), `extracted/legal/report.json` (правовой контур) |
| Бюджеты и версии контрактов | `game-budgets [game]... [--config] [--usage] [--output] [--strict]`, `game-budgets record <game> ...`, `migrate-contracts [--game] [--write] [--check] [--output]` | `extracted/budgets/report.json` (время/размер/стоимость ИИ по играм), `extracted/telemetry/usage.json`, `extracted/contracts/migrations.json` (проверка/миграции версий контрактов) |
| Валидация и dev-эталон | `emulate`, `render-vdp`, `render-audio`, `hardware-trace`; `oracle`, `diff-bench`, `equivalence`, `vdp-golden`, `corpus` | состояние эмулятора/PNG/WAV/трассы; сверка с Genesis Plus GX (dev-only, в продукт не входит) и корпусный прогон |

Эмулятор и VDP/звук/HLE-стек Runtime описаны в [knowledge/emulator.md](knowledge/emulator.md), [knowledge/vdp-renderer.md](knowledge/vdp-renderer.md), [knowledge/audio-hardware.md](knowledge/audio-hardware.md), [knowledge/native-scenes.md](knowledge/native-scenes.md), [knowledge/input-regions-saves.md](knowledge/input-regions-saves.md), [knowledge/runtime-performance.md](knowledge/runtime-performance.md). Точность: скомпилированные ядра/HLE используют точные тайминги GPGX, `M68kState`-эмулятор — приближённые; звук sample-based (эквивалентность по объективным метрикам, не побайтовая).

### Результаты в `workspace/extracted/`

Все производные данных попадают в `workspace/extracted/<game>/` (каталог в `.gitignore` — не коммитится):

```text
workspace/extracted/dune/
├── header.md                 # отчёт инспектора
├── report.md / manifest.json # полный реверс (full-reverse)
├── graphics/
│   ├── title_screen.png, palette.json
│   ├── screens/screens.json + <scene>.png
│   ├── tilesets/tilesets.json + <id>.json
│   └── sprites/<name>.{png,json}
├── levels/<name>.{json,png}
├── texts/{texts.json,font.json}  # строки и шрифт игры (16.2)
├── sounds/
│   ├── driver.json, main_theme.mid
│   ├── sound_bank.json, rendered/*.wav
│   ├── remake_audio.json, sound_map.json, trace_audio.wav
│   └── midi/*.mid            # GEMS-песни из sound-map
├── logic/
│   ├── <name>.ts, program.json, data_tables.json
├── gameplay/gameplay.json, generated-rules.json  # данные игры + автогенерация правил (14.3)
├── game-model/{game_model.json,extraction.json}  # data-driven модель + evidence/confidence (17.2)
├── vdp/ / analysis/          # отчёты авторазбора (vdp-assets, code-map, data-map, autoconfig, mutability_markup, semantic-coverage)
├── corpus/metrics.json       # метрики авторазбора по корпусу (corpus-metrics)
├── core/                     # AOT M68k-ядро: *.core.{ir.json,ts,wasm} + native-core.json; program.linked.{json,ts,wasm} + program.linked.rom + linked-core.json + exact-core.json (recompile / --link)
├── lifted/                   # автоаннотация/подъём IR (14.1): lifted-program.json + runtime.ts, <subsystem>.ts, index.ts (lift-ir / extract-all); subsystem-migration.json (14.2, migrate-subsystems)
└── remake/
    ├── base/base.json + base/assets/   # неизменяемая Base Pack v2 (assets/core/ — точное ядро локально)
    ├── project.json                    # слои правок Project (создаётся при первом экспорте)
    ├── project-export.json             # экспорт проекта (JSON-слои) отдельно от базы (export-project / Studio)
    ├── pack.json + assets/             # итоговый Remake Pack («Base + Project»)
    └── web/{index.html,runtime.js,build.json}  # статическая сборка для публикации (build-remake / кнопка Studio)
```

Открыть `remake/web/index.html` можно напрямую (`file://`) или раздачей через `web`; `?demo=1` проигрывает скриптованный демо-реплей (а в режиме кампании по `game-model` автоматически подтверждает экраны до финала), `?mode=fidelity` (или кнопка режима на странице) запускает точную копию ROM, `?headless=1&frames=N` — синхронный headless-прогон точной копии без Canvas/RAF/сети (отчёт в `__remakeDebug.getHeadlessReport()`), `?mode=remake` — ремейк (по умолчанию). `build.json` содержит `budgets` (лимиты/факт/`withinBudget`) для `runtime.js`/`index.html`/встроенных data URL. Подробности форматов — [knowledge/browser-remake.md](knowledge/browser-remake.md), [knowledge/native-scenes.md](knowledge/native-scenes.md) и [knowledge/runtime-performance.md](knowledge/runtime-performance.md).

---

## 📚 Документация

Полная карта документации — [docs/README.md](docs/README.md): архитектура, CLI, история этапов, база знаний, процесс, реестр техдолга.

## 🧑‍💻 Разработка

Зависимости и версии — в `package.json` (источник правды). Node.js ≥ 22 (Docker: 24).

```bash
npm install
npm test                    # vitest: синтетика всегда; r2/dune/oracle-сьюты — при наличии
npm run typecheck           # tsc по packages/services + src + tests
npm run build               # project references → dist/index.js
npm run check:boundaries    # только тест границ монорепозитория
npm run e2e:install         # dev-only Chromium Playwright в gitignored workspace/browsers/
npm run test:e2e            # E2E продукта в настоящем браузере (без браузера — skipIf)
npm run docs:cli            # обновить docs/cli.md из src/cli-commands.ts
npm run docs:check          # проверить, что docs/cli.md актуален
npm run build:web           # статическая сборка dist/web (по умолчанию dune)
npm run play                # собрать и открыть браузерный ремейк

# Интеграционные тесты с radare2 и реальным ROM — в контейнере:
docker-compose run --rm --entrypoint npm ai-reverser test
```

- Golden-сверка декодеров Sonic 1: байты реальных ассетов не коммитятся. Положите `Flowers at Ending.kos`, `Sega Logo (REV00).nem` и `Sega Logo (REV00).eni` в `workspace/roms/sonic/golden/` (gitignored) или задайте `SONIC_GOLDEN_PATH`; без файлов golden-тесты скипаются, в CI гоняется синтетика.
- Dev-only оракул (Genesis Plus GX WASM, некоммерческая лицензия, **не входит в продукт**): `npm run oracle:install` ставит внешний пакет в gitignored `workspace/oracle/`; без него интеграционные тесты с оракулом скипаются. Границы и лицензия — [knowledge/oracle.md](knowledge/oracle.md).
- Векторы стандартного набора MC68000 — `npm run fetch:m68000-tests` (gitignored `workspace/test-suites/`).
- Dev-only E2E в настоящем браузере (Playwright Chromium, Apache-2.0, **не входит в продукт/сборки**): `npm run e2e:install` ставит браузер в gitignored `workspace/browsers/`, `npm run test:e2e` проверяет `remake/web`/`dist/web`/Studio на синтетической фикстуре; без браузера сценарии скипаются. Подробности — [knowledge/browser-testing.md](knowledge/browser-testing.md).

### Правовые ограничения

- ROM-файлы, извлечённые ассеты (`workspace/extracted/`), кэш трасс (`workspace/traces/`), оракул (`workspace/oracle/`) и тестовые векторы не коммитятся.
- ROM и производные (Base Pack, точное ядро, ROM-образ `program.linked.rom`, рекомпилированный код, извлечённые данные) хранятся только локально в gitignored `workspace/` и не публикуются.
- Публикуется **проект-ремейк** (`build-remake <game> --publish` или кнопка Studio с режимом «Проект-ремейк»: `build.json.legal.publication = "remake-project"`, без ROM-образа, точного ядра, native-сцен и рекомпилированного кода; все игровые функции обязаны быть `open`, override допустим только поверх open, иначе сборка отклоняется ошибкой `Function dispatch violation`) либо **пользовательская сборка из своего ROM** (`build-remake <game> --own-rom` или явный режим Studio «Сборка из своего ROM»: `own-rom-build` с декларацией `ownRomAttestation`). Локальная сборка по умолчанию (`--local`/`local-build`) помечена `local-only` и для распространения не предназначена. Проверка — `legal-contour` (отчёт `extracted/legal/report.json`); подробности — [knowledge/legal-contour.md](knowledge/legal-contour.md), [knowledge/function-dispatch.md](knowledge/function-dispatch.md).
- `project-export.json` (особенно слои `patches`/`overrides`) может содержать фрагменты производного кода и хранится только локально в gitignored `workspace/extracted/`.

Конвенции и команды для AI-агентов — в [AGENTS.md](AGENTS.md).
