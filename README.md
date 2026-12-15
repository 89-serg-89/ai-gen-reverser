# 🎮 AI Genesis Reverser

> Система AI-агентов для извлечения графики, звуков и игровой логики из ROM-файлов Sega Genesis / Mega Drive (.gen) с целью создания современных браузерных ремейков.

---

## 💡 Идея проекта

Старые игры — это не просто развлечение, это **цифровое наследие**. Но их код заперт в бинарных файлах, написанных на ассемблере Motorola 68000, с хитрыми форматами сжатия и специфичной работой с памятью. Разобраться в этом вручную — работа на месяцы для опытного реверс-инженера.

**AI Genesis Reverser** — это попытка автоматизировать этот процесс с помощью оркестра специализированных AI-агентов. Каждый агент решает свою узкую задачу: один парсит заголовок ROM, другой дизассемблирует код, третий ищет графику, четвёртый переводит ассемблер в TypeScript.

### Ключевая философия

Мы **не** строим эмулятор на JavaScript.  
Мы **не** пытаемся переписать весь ROM в TypeScript (это нереально из-за memory-mapped I/O и таймингов).

Мы строим **конвейер извлечения знаний**:

```raw
┌─────────────┐ ┌────────────────────────┐ ┌──────────────────────┐
│ .gen ROM │ ───▶ │ AI-агенты (оркестр) │ ───▶ │ Извлечённые данные │
│ (бинарник) │ │ │ │ │
└─────────────┘ │ • Inspector │ │ • PNG тайлы/спрайты │
│ • AssetHunter │ │ • JSON палитры/карты│
│ • LogicAnalyzer │ │ • TS-функции логики │
│ • TeamLead │ │ • MIDI звуки │
└────────────────────────┘ │ • MD документация │
└──────────┬───────────┘
│
▼
┌─────────────────────────┐
│ Браузерный ремейк │
│ (Canvas/Phaser/React) │
└─────────────────────────┘
```

### Почему именно так?

1. **Sega Genesis использует memory-mapped I/O.** Запись по адресу `0xC00004` — это не "сохранить переменную", а "отправить команду видеочипу VDP". В JS нет VDP, поэтому прямая трансляция всего кода невозможна.
2. **Код и данные перемешаны.** В ROM нет чёткой границы — LLM не может просто "прочитать весь файл". Нужен итеративный анализ по частям.
3. **Изолированные алгоритмы — идеальная задача для AI.** Функция расчёта урона юнита или чтения джойстика легко переводится в чистый TypeScript без побочных эффектов.
4. **Масштабируемость через конфиги.** Ядро универсально для любой GEN игры. Специфика (адреса, драйвер звука, алгоритмы сжатия) вынесена в `workspace/games-configs/<game>.json`.

---

## 🎯 Что получаем на выходе

| Тип данных               | Формат             | Применение                                             |
| ------------------------ | ------------------ | ------------------------------------------------------ |
| Графика (тайлы, спрайты) | PNG, JSON          | Рендер в Canvas/WebGL                                  |
| Палитры                  | JSON (hex-цвета)   | Настройка рендерера                                    |
| Карты уровней            | JSON-массивы       | Загрузка в игровой движок                              |
| Игровая логика           | TypeScript-функции | Прямое использование в ремейке                         |
| Музыка                   | MIDI, JSON         | Замена на современные треки или использование как есть |
| Документация             | Markdown           | Понимание структуры игры                               |

### Что проект НЕ делает

- ❌ Не запускает оригинальный ROM в браузере (для этого есть готовые эмуляторы на WASM)
- ❌ Не патчит оригинальный `.gen` файл (это отдельная задача ROM-хакинга)
- ❌ Не переписывает весь ROM в TypeScript (физически невозможно)
- ❌ Не заменяет живого реверс-инженера в сложных случаях (агент — помощник, а не волшебник)

---

## 🛠️ Основные функции

### 🔍 Анализ ROM

- Парсинг заголовка Sega ROM (название, copyright, контрольная сумма, адреса ROM/RAM)
- Валидация чексуммы
- Построение карты памяти игры
- Генерация структурированного Markdown-отчёта

### 🎨 Извлечение графики

- Поиск тайлов и спрайтов по сигнатурам и паттернам
- Декодирование planar 4bpp тайлов 8×8
- Извлечение палитр (BGR 4-bit → RGB 8-bit)
- Поддержка алгоритмов сжатия (Kosinski, Nemesis, Enigma)
- Рендер в PNG через `pngjs`

### 🎵 Извлечение звуков

- Детекция звукового драйвера (GEMS, SMPS, custom)
- Парсинг нотных данных Z80
- Конвертация в стандартный MIDI
- Извлечение патчей инструментов YM2612

### 🧠 Анализ игровой логики

- Дизассемблирование функций Motorola 68000 через `radare2`
- Перевод M68k ассемблера в TypeScript с комментариями
- Автоматическое именование функций (`sub_4000` → `calculate_unit_damage`)
- Поиск ключевых паттернов (чтение джойстика, главный цикл, структура юнитов)

### 📦 Инфраструктура

- Полная изоляция в Docker (не засоряет хост)
- Git-история всех изменений агентов (возможность отката)
- Белый список команд для безопасности
- Масштабируемость на любые GEN игры через конфиги
- RAG-база знаний по архитектуре Genesis

---

## 🏗️ Архитектура

### Агенты

| Агент                | Роль                                        |
| -------------------- | ------------------------------------------- |
| `RomInspectorAgent`  | Парсит заголовок, строит карту памяти       |
| `AssetHunterAgent`   | Находит графику/звуки, извлекает в PNG/JSON |
| `LogicAnalyzerAgent` | Дизассемблирует и переводит логику в TS     |
| `ReverserTeamLead`   | Оркестратор пайплайна, коммитит результаты  |

### Инструменты (Tools)

| Инструмент                | Назначение                     |
| ------------------------- | ------------------------------ |
| `RomParserTool`           | Парсинг заголовка ROM          |
| `DisassemblerTool`        | Обёртка над `radare2`          |
| `AssetExtractorTool`      | Выгрузка сырых байтов          |
| `TileDecoderTool`         | Декодирование тайлов в PNG     |
| `PaletteExtractorTool`    | Извлечение палитры             |
| `SoundDriverDetectorTool` | Определение звукового драйвера |
| `MidiConverterTool`       | Конвертация в MIDI             |
| `WorkspaceTool`           | Работа с файлами               |
| `GitTool`                 | Коммиты и откаты               |
| `CommandTool`             | Безопасный запуск CLI          |

### Ядро (переиспользовано из `ai-start`)

- `agent.ts` — базовый цикл агента с tool-calling
- `llm-provider.ts` — абстракция над LLM
- `message-bus.ts` — логирование и коммуникация
- `shared-context.ts` — общий контекст между агентами

---

## 🧱 Технологии

- **Runtime:** Node.js 24 + TypeScript
- **AI:** OpenAI API (GPT-4o) / Claude / Ollama (локально)
- **Реверс-инжиниринг:** Radare2 (дизассемблер M68k)
- **Графика:** `pngjs` (рендер PNG), `sharp` (опционально)
- **Звук:** `midi-writer-js` (генерация MIDI)
- **Валидация:** `zod` (схемы данных)
- **Изоляция:** Docker + docker-compose
- **История:** Git (автокоммиты агентов)

---

## 🚀 Быстрый старт

### 1. Клонирование и настройка

```bash
git clone https://github.com/89-serg-89/ai-gen-reverser.git
cd ai-gen-reverser
cp .env.example .env
# Заполни OPENAI_API_KEY (или другую LLM) в .env
```

### 2. Положи ROM в workspace

```bash
mkdir -p workspace/roms
cp /path/to/Dune.gen workspace/roms/dune.gen
```

### 3. Запуск в Docker

```bash
# Инспекция ROM (создаёт header.md)
docker-compose run --rm ai-reverser inspect ./workspace/roms/dune.gen

# Извлечение графики заглавного экрана
docker-compose run --rm ai-reverser extract-graphics ./workspace/roms/dune.gen

# Извлечение звуков
docker-compose run --rm ai-reverser extract-sounds ./workspace/roms/dune.gen

# Анализ игровой логики
docker-compose run --rm ai-reverser analyze-logic ./workspace/roms/dune.gen

# Полный пайплайн
docker-compose run --rm ai-reverser full-reverse ./workspace/roms/dune.gen
```

### 4. Результаты

Все извлечённые данные попадают в workspace/extracted/<game>/

```raw
workspace/extracted/dune/
├── header.md # Отчёт инспектора
├── graphics/
│ ├── title_screen.png # Заглавный экран
│ ├── palette.json # Палитра
│ └── tiles/ # Отдельные тайлы
├── sounds/
│ └── main_theme.mid # Главная тема
└── logic/
├── unit_movement.ts # Логика движения юнитов
└── combat.ts # Боевая система
```

### 📚 База знаний

В папке knowledge/ хранится документация, которую агенты используют через RAG:

- m68k-instructions.md — справочник по ассемблеру Motorola 68000
- genesis-memory-map.md — карта памяти Sega Genesis
- vdp-registers.md — регистры видеочипа VDP
- compression-algorithms.md — алгоритмы сжатия (Kosinski, Nemesis, Enigma)
- sound-drivers.md — форматы GEMS, SMPS, Z80

### 🎮 Примеры использования

Пример 1: Извлечение палитры

```bash
docker-compose run --rm ai-reverser extract-palette ./workspace/roms/dune.gen 0x1A0000 32
```

Результат: workspace/extracted/dune/graphics/palette.json

```json
{
  "colors": ["#000000", "#00AA00", "#00FF00", "#AA5500", ...],
  "format": "genesis-4bpp-bgr",
  "source": "0x1A0000"
}
```

### Пример 2: Анализ функции

```bash
docker-compose run --rm ai-reverser analyze-function ./workspace/roms/dune.gen 0x4000 50
```

Результат: workspace/extracted/dune/logic/sub_4000.ts

```ts
/**
 * Читает состояние джойстика игрока 1
 * Адрес: 0x4000
 *
 * Оригинальный M68k:
 *   MOVE.B $A10003, D0
 *   ANDI.B #$C0, D0
 *   ...
 */
export function readJoystickInput(): JoystickState {
  // Реализация на TypeScript
}
```

### Пример 3: Работа с другой игрой

```bash
# Создаём конфиг для Sonic
cat > workspace/games-configs/sonic.json << 'EOF'
{
  "id": "sonic",
  "name": "Sonic the Hedgehog",
  "romFile": "sonic.gen",
  "soundDriver": "SMPS",
  "knownCompression": ["kosinski", "nemesis"]
}
EOF

# Запускаем пайплайн для Sonic — тот же код, другой конфиг
docker-compose run --rm ai-reverser full-reverse ./workspace/roms/sonic.gen
```

## 🧑‍💻 Разработка

Зависимости и версии — в `package.json` (источник правды). Node.js ≥ 22 (Docker: 24).

npm install
npm test # vitest: фикстура всегда; r2/dune-сьюты — при наличии
npm run typecheck # tsc по src + tests
npm run build

# интеграционные тесты с radare2 и реальным ROM — в контейнере:

docker-compose run --rm --entrypoint npm ai-reverser test

Конвенции и команды для AI-агентов — в [AGENTS.md](AGENTS.md).
