# 🎮 AI Genesis Reverser

> Система AI-агентов и детерминированных инструментов для извлечения графики, звуков, данных и игровой логики из ROM-файлов Sega Genesis / Mega Drive (.gen) — с целью создания современных браузерных ремейков.

---

## 💡 Идея проекта

Старые игры — цифровое наследие, но их код заперт в бинарных файлах на ассемблере Motorola 68000, с хитрыми форматами сжатия и специфичной работой с памятью. **AI Genesis Reverser** автоматизирует реверс-инжиниринг оркестром специализированных агентов и детерминированных инструментов: один парсит ROM, другой дизассемблирует код, третий ищет графику, четвёртый переводит логику в TypeScript.

### Ключевая философия

- **Мы не делаем браузерный эмулятор ROM как продукт.** Встроенный детерминированный эмулятор M68k/Z80/YM2612 (полный MC68000, статус 9.2–9.4) живёт в Extractor как инструмент валидации гипотез и источник трасс; железо браузерного Runtime — VDP-модель/рендерер с этапа 12.1 (`packages/runtime/src/core/vdp.ts`, реэкспорт в Extractor), звуковое железо/AudioWorklet/HLE Z80 с этапа 12.2 (`core/genesis-audio-core.ts`, `core/genesis-audio-hardware.ts`, `core/audio-worklet.ts`, `core/sound-driver-hle.ts`), ввод 3/6 кнопок, регионы NTSC/PAL, SRAM, save states и reset с этапа 12.3 (`core/{genesis-controller,genesis-region,genesis-sram}.ts`, `remake/{input,game-runtime}.ts`) и точная копия с этапа 12.4 — HLE-система/Z80/звук (`core/{hle-genesis,genesis-sound,z80}.ts`) и исполнение готового WASM-артефакта `exact-core` в `NativeCoreSession` (сцены `native`, режим `fidelity`, переключатель `fidelity`/`remake`); с этапа 12.5 — 60 fps-батч точной копии, `runNativeHeadless`/`?headless=1`, бюджеты размера/старта и корпус `corpus --browser`, с этапа 12.6 — точные тайминги GPGX/VDP-эквивалентность Dune (кадры/RAM/аудио-метрики), закрытие `indirect-bounds` указателями на функции и изоляция звука режимов `fidelity`/`remake`; dev-only эталон Genesis Plus GX в продукт не входит.
- **Мы не переписываем весь ROM в TypeScript.** Цель текущего конвейера — извлечение знаний и ассетов: графика, звук, уровни, данные, читаемые TS-функции, а затем версионируемый Remake Pack для браузерного рантайма. Полная рекомпиляция — в планах [ROADMAP.md](ROADMAP.md) (этап 11).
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
- ❌ Не переписывает весь ROM в TypeScript в рамках текущего конвейера (план — этап 11 ROADMAP)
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

Открыть `http://127.0.0.1:3000` → карточка игры → **«Ремейк»** (или сразу `/remake/<game>/`). Шаги 2–3 можно объединить: `node dist/index.js build-remake dune --serve` — соберёт ремейк и напечатает ссылку на предпросмотр. Там же доступен **Studio UI** (`/studio/<game>/`): редакторы палитр/спрайтов/уровней/звука поверх Base Pack, инспектор сущностей, timeline трасс, diff кадров, hot reload предпросмотра, конфликты и регрессии, **публикация игры одной кнопкой** (`/api/publish` → `remake/web/`) и экспорт JSON-слоёв проекта отдельно от базы (`/api/export-project` → `remake/project-export.json`, CLI `export-project`), а также **ИИ-ассистент** (работает только с Base Pack, разметкой и SDK; каждое предложенное изменение применяется к Project и подтверждается детерминированным headless-прогоном, при провале отклоняется).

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

| Что нужно | Команда (детали — [docs/cli.md](docs/cli.md)) | Что получается |
| --- | --- | --- |
| Заголовок ROM | `inspect <rom>` | `header.md`, сопоставление с `games-configs/<game>.json` |
| Заглавный экран | `extract-graphics <rom>`, `extract-palette <rom>` | `graphics/{title_screen.png, palette.json}`; форматы Dune LZSS, Kosinski, Nemesis, Enigma |
| Спрайты и анимации | `extract-sprites <rom> [sprite]` | `graphics/sprites/<name>.{png,json}` (SAT/definitions, палитровые линии, flips, атлас) |
| Уровни | `extract-levels <rom> [level]` | `levels/<name>.json` + PNG-превью (слои, скролл, метатайлы, коллизии, HUD, циклы палитр) |
| Звуковой драйвер | `extract-sounds <rom>` | `sounds/driver.json` (GEMS/SMPS/custom; Kosinski-сжатый Z80-образ) |
| Музыка | `extract-midi` / `extract-music <rom> [track]` | MIDI из GEMS-подобных банков Dune (`sounds/*.mid`) |
| Звук для ремейка | `extract-audio <rom> [track-or-sfx]` | `sounds/sound_bank.json` (FM/PSG/PCM-патчи, треки, SFX) + `sounds/rendered/*.wav` |
| Логика | `analyze-function`, `analyze-logic <rom> [fn]` | `logic/*.ts`, `logic/program.json` (окна кода функций, граф вызовов) |
| Данные игры | `extract-data-table`, `analyze-gameplay <rom>` | `logic/data_tables.json`, `gameplay/gameplay.json` |
| Всё сразу | `full-reverse` / `extract-all <rom>` | `manifest.json`, `report.md`, графика/звук/логика + спрайты/уровни/gameplay, `core/` (AOT/точное ядро), `analysis/mutability_markup.json`, `lifted/` (автоаннотированный TS по подсистемам), `remake/pack.json` (SoundBank — отдельно `extract-audio`) |
| Автоаннотация и подъём IR | `lift-ir <rom> [output] [--game-config] [--gameplay] [--markup] [--code-map] [--linked]` | `lifted/lifted-program.json` (`lifted-program` v1: подсистемы, аннотации портов/памяти/вызовов, confidence/evidence) + читаемые TS-модули `runtime.ts`, `<subsystem>.ts`, `index.ts` |
| «Удушающая» миграция | `migrate-subsystems <rom> [lifted] [--linked] [--frames] [--input-masks] [--audio] [--output]` | `lifted/subsystem-migration.json` (`subsystem-migration` v1): заменяет подсистемы по одной (`input→movement→ai→combat→hud→menu→map`) сгенерированными из IR пошаговыми функциями и сверяет каждый шаг с точным ядром по VDP-кадрам/RAM/регистрам/тактам (и PCM) |
| Автогенерация правил | `generate-rules <rom> [output] [--game-config] [--gameplay] [--markup] [--lifted] [--code-map] [--data-map] [--id]` | `gameplay/generated-rules.json` (`generated-rules` v1) + `gameplay/gameplay.json`: сущности, размещения, правила победы/поражения/миссии, таблицы, константы, entry points с evidence/confidence — без адаптеров под игру; ручной config/gameplay накладывается как патч; `extract-all` делает это автоматически |
| Доля пересказанного кода | `semantic-coverage <rom> [lifted] [--migration] [--retellings] [--version] [--output]` | `analysis/semantic-coverage.json` (`semantic-coverage` v1): доля пересказанных функций/инструкций по `lifted-program`, свидетельства из `subsystem-migration` (`migrated`) и манифеста `semantic-retelling`, разбивка по подсистемам и история роста версий (Dune — эталон 100%) |
| Очередь всех ROM | `process-all [--mode exact|remake] [--jobs n] [--no-scan] [--rom <path>]... [--force] [--dry-run] [--output <path>] [--cache <path>]` | `extracted/queue/{report.json,cache.json}`: обработка всех ROM из `workspace/roms` (или `--rom`) с кэшем по хэшу, параллельными дочерними задачами и продолжением после прерывания; `exact` — только точное ядро (`recompile --link`), `remake` — полный `extract-all`; подробности — `docs/cli.md`, `knowledge/process-queue.md` |
| Паспорт качества корпуса | `quality-passport [--rom <path>]... [--no-scan] [--frames n] [--region ntsc|pal] [--oracle] [--output <path>] [--tool-fingerprint <label>] [--improvement <label>] [--force-rerun]` | `extracted/corpus/passport.json` (`quality-passport` v1): грейды A/B/C/D по каждому ROM (корпус + точное ядро + Remake Pack + semantic/equivalence), кластеры причин «одна причина — много игр», автоочередь доработок с потенциалом грейда, история перепрогонов и изменения после улучшения; подробности — `docs/cli.md`, `knowledge/quality-passport.md` |
| Ремейк | `remake`, `build-remake [--project]`, `rebase-project`, `export-project`, `play` | Base Pack + Project → `remake/{base,pack.json,assets,web}`; слои проекта (assets/data/bindings/hooks/overrides/patches/new), включая подмену спрайтов/сцен/палитр/звука через `bindings` без изменения логики, замену функций с контрактом/проверкой трасс через `overrides` и правку открытой логики через `patches` (TS/diff); перебазирование проекта на новую Base Pack (`rebase-project`, авто при переизвлечении, отчёт конфликтов); `export-project` — JSON-слои (`remake/project-export.json`) отдельно от базы |
| Просмотр и Studio | `web [port] [host]` | менеджер игр, просмотрщик ассетов, раздача `/remake/<game>/` и Studio UI `/studio/<game>/`: дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука (слои Project без изменения Base Pack), инспектор сущностей, timeline трасс, diff PNG-кадров, предпросмотр с hot reload, конфликты и регрессии, **публикация одной кнопкой** (`POST /api/publish` собирает `remake/web/`) и экспорт JSON-слоёв (`POST /api/export-project`), ИИ-ассистент (Base Pack + разметка + SDK, каждое изменение подтверждается headless-прогоном; нужен `OPENAI_API_KEY` у сервера) |
| Без конфига | `code-map`, `data-map`, `sound-map`, `extract-vdp-assets`, `autoconfig`, `mutability-markup`, `corpus-metrics` | отчёты `code-map`/`data-map`/`sound-map`/`vdp-assets`/`autoconfig`/`mutability-markup`/`corpus-metrics` v1, PNG сцен/спрайт-листа, MIDI/WAV из трассы, черновик конфига с evidence/confidence и diff с ручным конфигом, разметка изменяемости (сущности/функции/память/события/хуки), метрики покрытия/пробелов по корпусу |
| Точное ядро (AOT) | `recompile <rom> [address] [instruction-count]`, `recompile <rom> --link [--run <frames>] [--region ntsc|pal] [--vector] [--no-fallback]` | IR + читаемый TS + WASM-модуль (`core/*.core.*`, `native-core.json`) для окна/функций; `--link` — связанная программа (`program.linked.{json,ts,wasm}`, `linked-core.json`: функции ROM/RAM, jump-таблицы, данные, проверка границ косвенных переходов `indirect-bounds`); `--link --run` — исполнение WASM-ядра на HLE-модели Genesis (VDP/звук/прерывания/таймеры/кадры, векторные исключения `--vector`, запасная динамическая интерпретация `fallback`); `exact-core.json` (карта функций) и `program.linked.rom` (образ ROM для браузерной HLE-памяти, с 12.4) переносятся в Base Pack локально (`base/assets/core/`, base-only, не в git); при наличии образа экспорт добавляет сцену `native` (режим точной копии в рантайме) |
| Валидация | `emulate`, `render-vdp`, `render-audio`, `hardware-trace` | состояние эмулятора, PNG кадра VDP, WAV PCM, `HardwareTrace` v1 |
| Dev-only эталон | `oracle`, `diff-bench`, `equivalence`, `vdp-golden`, `corpus` | сверка с Genesis Plus GX, дифференциальный отчёт, эквивалентность HLE-ядра на скриптах/fuzz с объективными аудио-метриками (RMS/огибающая/лаг/допуски), golden-сверка VDP-рендерера Runtime (`vdp-golden`), корпусный прогон (в т.ч. `--browser` через точное ядро с бюджетами старта/60 fps) |

Встроенный эмулятор (`services/extractor/src/core/{m68k-emulator,ym2612,sn76489}.ts`; VDP-модель/рендерер — `packages/runtime/src/core/vdp.ts`, реэкспорт `services/extractor/src/core/vdp.ts`; звуковое железо — `packages/runtime/src/core/{genesis-audio-core,genesis-audio-hardware,audio-worklet,sound-driver-hle}.ts`, реэкспорт `core/{ym2612,sn76489}.ts`; ввод/регионы/SRAM — `packages/runtime/src/core/{genesis-controller,genesis-region,genesis-sram}.ts`; HLE-система/Z80/звук — `packages/runtime/src/core/{hle-genesis,genesis-sound,z80}.ts`, тонкие реэкспорты в Extractor; точная копия — `packages/runtime/src/core/{native-core-wasm,native-core-session}.ts`) — полный MC68000 (`exceptionMode: "vector"`), VDP (регистры/VRAM/CRAM/VSRAM/DMA/спрайты/shadow-highlight, снимки `vdp-state`, Canvas 2D backend, golden-сверка `vdp-golden` с оракулом), Z80 + YM2612 + SN76489 + DAC с handshake 68k↔Z80, браузерное звуковое железо Runtime (общий тракт YM2612+PSG+DAC с покадровым аккумулятором и захватом PCM, AudioWorklet-синтез, HLE Z80-драйвер `SoundBank` → регистры), геймпады 3/6 кнопок с TH-протоколом, региональный тайминг NTSC/PAL, SRAM по заголовку `"RA"`, save state `remake-save-state` v1, reset и режим точной копии ROM (WASM-ядро `exact-core` на браузерной HLE, сцены `native`, `?mode=fidelity`). Точность: такты GPGX точные для скомпилированных ядер/HLE (регионы 128006/152923, VBlank-first, bus-refresh, DMA-столы), `M68kState`/эмулятор — приближённые; звук — детерминированная sample-based модель (эквивалентность аудио проверяется по RMS/огибающей/лагу, не побайтово); переключение `fidelity`/`remake` не смешивает звук трактов. Ограничения — [knowledge/emulator.md](knowledge/emulator.md), [knowledge/vdp-renderer.md](knowledge/vdp-renderer.md), [knowledge/audio-hardware.md](knowledge/audio-hardware.md), [knowledge/input-regions-saves.md](knowledge/input-regions-saves.md), [knowledge/native-scenes.md](knowledge/native-scenes.md), [knowledge/runtime-performance.md](knowledge/runtime-performance.md).

### Результаты в `workspace/extracted/`

Все производные данных попадают в `workspace/extracted/<game>/` (каталог в `.gitignore` — не коммитится):

```text
workspace/extracted/dune/
├── header.md                 # отчёт инспектора
├── report.md / manifest.json # полный реверс (full-reverse)
├── graphics/
│   ├── title_screen.png, palette.json
│   └── sprites/<name>.{png,json}
├── levels/<name>.{json,png}
├── sounds/
│   ├── driver.json, main_theme.mid
│   ├── sound_bank.json, rendered/*.wav
│   ├── sound_map.json, trace_audio.wav
│   └── midi/*.mid            # GEMS-песни из sound-map
├── logic/
│   ├── <name>.ts, program.json, data_tables.json
├── gameplay/gameplay.json, generated-rules.json  # данные игры + автогенерация правил (14.3)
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

Открыть `remake/web/index.html` можно напрямую (`file://`) или раздачей через `web`; `?demo=1` проигрывает скриптованный демо-реплей, `?mode=fidelity` (или кнопка режима на странице) запускает точную копию ROM, `?headless=1&frames=N` — синхронный headless-прогон точной копии без Canvas/RAF/сети (отчёт в `__remakeDebug.getHeadlessReport()`), `?mode=remake` — ремейк (по умолчанию). `build.json` содержит `budgets` (лимиты/факт/`withinBudget`) для `runtime.js`/`index.html`/встроенных data URL. Подробности форматов — [knowledge/browser-remake.md](knowledge/browser-remake.md), [knowledge/native-scenes.md](knowledge/native-scenes.md) и [knowledge/runtime-performance.md](knowledge/runtime-performance.md).

---

## 📚 Документация

- [docs/README.md](docs/README.md) — карта документации; [docs/architecture.md](docs/architecture.md) — монорепозиторий и границы сервисов, Base Pack v2, Project и слои, SDK v0 и хуки, dev-only оракул.
- [docs/cli.md](docs/cli.md) — справочник всех CLI-команд (генерируется из `src/cli-commands.ts`: `npm run docs:cli`).
- [knowledge/README.md](knowledge/README.md) — база знаний по железу Genesis, форматам сжатия, звуку, эмулятору, оракулу и авторазбору.
- [ROADMAP.md](ROADMAP.md) — North Star, план этапов 10–17, уровни качества; [docs/history.md](docs/history.md) — архив подробных записей «Реализовано» этапов 0–12.6.
- [AGENTS.md](AGENTS.md) — команды, конвенции и процесс для AI-агентов; [docs/process/](docs/process/) — исторические логи ревью и аудита этапов.
- [LICENCE](LICENCE) — MIT.

---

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
- Для публикации копируйте собранный `remake/web/` (или пользовательскую сборку из своего ROM) во внешний дистрибутив; рекомпилированный код ROM — производная, только локально. `project-export.json` (особенно слои `patches`/`overrides`) может содержать фрагменты производного кода и хранится только локально в gitignored `workspace/extracted/`.

Конвенции и команды для AI-агентов — в [AGENTS.md](AGENTS.md).
