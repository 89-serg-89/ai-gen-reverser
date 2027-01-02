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

> **Статус:** точная копия (`fidelity`) работает; полноценный ремастер (свой игровой UI, анимации, геймплей всех 27 миссий, публикуемая сборка) — [этап 21 ROADMAP](ROADMAP.md) (запланирован; текущее состояние и пробелы зафиксированы в оговорке к этапу 20).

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

Предпросмотр в Studio показывает PNG-превью уровней/палитр/текстов и регрессию открытой логики до публикации; для правок логики (`patches`/`overrides`) регрессия запускается автоматически после сохранения. Правки существующих значений модели и скриптов не требуют программирования; произвольная замена открытой функции кодом — отдельный продвинутый слой `overrides` в той же панели (в режиме кампании по `game-model` слои `overrides` и SDK-хуки пока не исполняются в опубликованной игре — см. [реестр техдолга](docs/tech-debt.md), TD-149). Сквозные пользовательские сценарии правок и публикации проверяются E2E в реальном Chromium — см. [knowledge/browser-testing.md](knowledge/browser-testing.md) (сценарии 6–7); остаточные ограничения — [docs/tech-debt.md](docs/tech-debt.md).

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

Конвейер: ROM → `extract-all` (инспекция, графика/уровни/тексты/звук, логика, игровая модель, точное ядро, lifted/rules, `remake/pack.json`) → `build-remake <game>` (Base + Project → `remake/web/{index.html,runtime.js,build.json}`) → браузер. Полный синтаксис и опции всех команд — [docs/cli.md](docs/cli.md); технические форматы и ограничения — [knowledge/README.md](knowledge/README.md).

Результаты пишутся только в gitignored `workspace/extracted/<game>/`: `graphics/`, `levels/`, `texts/`, `sounds/`, `logic/`, `gameplay/`, `game-model/`, `lifted/`, `core/`, `analysis/`, `remake/{base,pack.json,assets,web}/`. Форматы и назначение подсистем — [knowledge/README.md](knowledge/README.md).

Флаги страницы (`?demo=1`, `?mode=fidelity`, `?mode=remake`, `?headless=1&frames=N`) и формат `build.json` (`budgets`, `legal`, `functionDispatch`) — [knowledge/browser-remake.md](knowledge/browser-remake.md), [knowledge/native-scenes.md](knowledge/native-scenes.md), [knowledge/runtime-performance.md](knowledge/runtime-performance.md), [knowledge/legal-contour.md](knowledge/legal-contour.md).

---

## 📚 Документация

Полная карта документации — [docs/README.md](docs/README.md): архитектура, CLI, история этапов, база знаний, процесс, реестр техдолга.

## 🧑‍💻 Разработка

Node.js ≥ 22 (в Docker — 24); версии зависимостей — `package.json`. Гейты, процесс и конвенции для AI-агентов — [AGENTS.md](AGENTS.md).

```bash
npm install
npm test                  # vitest (r2/dune/oracle-сьюты — при наличии)
npm run typecheck
npm run build
npm run check:boundaries
npm run e2e:install       # dev-only Chromium в gitignored workspace/browsers/
npm run test:e2e          # браузерный E2E (без браузера — skipIf)
npm run docs:cli          # обновить docs/cli.md из src/cli-commands.ts
npm run docs:check
npm run build:web         # статическая сборка dist/web (по умолчанию dune)
npm run play
docker-compose run --rm --entrypoint npm ai-reverser test  # r2 + реальный ROM
```

Dev-only инструменты (вне продукта/сборок) и их данные лежат в gitignored `workspace/`; установка, ограничения и условия `skipIf` — [knowledge/oracle.md](knowledge/oracle.md), [knowledge/browser-testing.md](knowledge/browser-testing.md). Секреты/LLM — через `.env` (см. `.env.example`); детерминированный маршрут работает без LLM.

### Правовые ограничения

- ROM, извлечённые данные (`workspace/extracted/`), кэш трасс (`workspace/traces/`), оракул (`workspace/oracle/`), тестовые векторы и golden-байты не коммитятся; всё производное от ROM хранится только локально.
- По умолчанию `build-remake` собирает `local-only` (`local-build`). Публикуется только проект-ремейк (`--publish` / Studio «Проект-ремейк»: без ROM-образа, точного ядра, native-сцен и рекомпилированного кода, все игровые функции `open`) или явная сборка из своего ROM (`--own-rom`, `own-rom-build` с `ownRomAttestation`). Проверка — `legal-contour`.
- Подробности правового контура, режимов публикации и `build.json.legal` — [knowledge/legal-contour.md](knowledge/legal-contour.md), [knowledge/function-dispatch.md](knowledge/function-dispatch.md).

Конвенции и команды для AI-агентов — в [AGENTS.md](AGENTS.md).
