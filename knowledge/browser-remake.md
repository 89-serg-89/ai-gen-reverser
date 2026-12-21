# Браузерный ремейк: Remake Pack и рантайм (Этап 7)

## Архитектура

Extract once → Remake Pack → Runtime.

- **Экспорт (Node)**: `src/core/remake-export.ts` читает `workspace/extracted/<game>/manifest.json` и уже извлечённые ассеты (PNG заглавного экрана, `palette.json`, MIDI, TS-функции логики), копирует их в `workspace/extracted/<game>/remake/assets/` и пишет `remake/pack.json`. ROM, radare2 и LLM не нужны.
- **Remake Pack (данные)**: версионируемый JSON (`schemaVersion: 1`) по zod-схеме `src/core/remake-pack.ts`. Содержит `game`, `title?`, `viewport`, `palettes`, `tilesets`, `sprites`, `scenes`, `levels`, `audio`, `logic`, `assets`, `warnings`. Пути ассетов — безопасные относительные POSIX-пути внутри пака; `romPath` и байты ROM в пак не попадают. Невалидный/частичный пак отклоняется с понятными ошибками (`RemakePackValidationError`), а отсутствующие при экспорте ассеты дают `warnings` и деградацию (например, пустой `scenes`).
- **Runtime (браузер)**: `src/remake/` не импортирует Node-модули. Читает только пак и ассеты. Сборка `npm run build:web` встраивает пак и ассеты (data URL) в `dist/web/runtime.js` + `dist/web/index.html`; страница открывается без сервера, Node.js и ROM.

## Команды

```bash
# 1. Экспорт пака из уже извлечённых ассетов (после full-reverse)
node dist/index.js remake dune
# → workspace/extracted/dune/remake/pack.json + remake/assets/...

# 2. Статическая сборка браузерного рантайма (по умолчанию игра dune)
npm run build:web
# → dist/web/index.html + dist/web/runtime.js

# Другая игра:
node dist/index.js remake sonic
node scripts/build-web.mjs sonic
```

## Секции Remake Pack

| Секция | Назначение в 7.1 | Задел на следующие этапы |
| --- | --- | --- |
| `palettes` | `[{ id, lines: hex[][] }]` из `palette.json` (по 16 цветов) | палитровые циклы, несколько палитр |
| `tilesets` | `[]` | спрайты/уровни (7.2–7.3) |
| `sprites` | `[]` | атласы и анимации (7.2) |
| `scenes` | заглавный экран `{ id: "title", kind: "title", background: { type: "image", asset, width, height }, paletteId?, music? }` | меню/уровни/катсцены |
| `levels` | `[]` | тайлмапы, коллизии (7.3) |
| `audio` | `{ tracks: [{ id, asset, format: "midi", ... }], sfx: [], patches: [] }` | YM2612/PSG/SFX (7.4) |
| `logic` | функции из `manifest.logic.functions` + `callGraph?` | исполняемая модель (7.5) |
| `assets` | `[{ path, kind, mediaType, bytes, sha256 }]` | все бинарные/текстовые ассеты пака |
| `warnings` | предупреждения экспорта/манифеста | — |

## Рантайм-каркас (`src/remake/`)

- `pack-loader.ts` — `loadRemakePack`, `createMapAssetStore`, `findMissingPackAssets`, `resolveScene` (сцена по id или первая `kind: "title"`).
- `game-loop.ts` — `FixedStepLoop` с шагом 1/60 с и обрезкой долгого кадра (`maxFrameSeconds`, по умолчанию 0.25 с); детерминирован по последовательности `deltaSeconds`.
- `input.ts` — `InputState` (битовая маска), маппинг клавиатуры (стрелки/WASD, Z/X/C, Enter/Space) и стандартного геймпада W3C, DOM-адаптер `attachKeyboardInput`.
- `renderer.ts` — `computeIntegerScale` (целочисленное масштабирование 320×224) и `drawScene` (Canvas 2D, `imageSmoothingEnabled = false`).
- `main.ts` + `index.html` — загрузка встроенного пака, отрисовка заглавного экрана, HUD-строка статуса (игра/сцена/шаги/ввод), ошибки показываются в `#error`.

## Конфиг игры

В `workspace/games-configs/<game>.json` добавлен обратно совместимый необязательный блок:

```json
"remake": {
  "title": "Dune: The Battle for Arrakis — Remake",
  "titleMusic": "mainTheme",
  "viewport": { "width": 320, "height": 224 }
}
```

`title` попадает в заголовок сцены/страницы, `titleMusic` выбирает трек из `audio.tracks` для заглавного экрана (если не найден — warning и первый трек), `viewport` задаёт виртуальный экран.

## Ограничения 7.1

- Заглавный экран рендерится как статическое PNG-изображение из пака; спрайты, тайлмапы уровней, скролл и коллизии появятся в 7.2–7.3.
- Звук в рантайме пока не воспроизводится (MIDI-файл только включён в пак как ассет); FM/PSG-синтез — 7.4.
- Логика включена в пак как исходники TS и граф вызовов без исполнения в рантайме — 7.5–7.6.
- Игровой слой (меню/миссия/победа/поражение) и headless-регрессии — 7.6–7.7; экспорт одной командой — 7.8.
- Добавление новой игры: получить `manifest.json` через `full-reverse`, при необходимости добавить `remake` в конфиг, выполнить `remake <game>` и `node scripts/build-web.mjs <game>`.
