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
| `tilesets` | `[]` | тайлсеты/тайлмапы уровней (7.3) |
| `sprites` | `[{ id, asset (PNG), metadata (JSON атласа), width, height, animations[], paletteId? }]` (7.2) | — |
| `scenes` | заглавный экран `{ id: "title", kind: "title", background: { type: "image", asset, width, height }, paletteId?, music?, sprites: [...] }`; `sprites[]` — размещения анимированных спрайтов (7.2) | меню/уровни/катсцены |
| `levels` | `[]` | тайлмапы, коллизии (7.3) |
| `audio` | `{ tracks: [{ id, asset, format: "midi", ... }], sfx: [], patches: [] }` | YM2612/PSG/SFX (7.4) |
| `logic` | функции из `manifest.logic.functions` + `callGraph?` | исполняемая модель (7.5) |
| `assets` | `[{ path, kind, mediaType, bytes, sha256 }]` | все бинарные/текстовые ассеты пака |
| `warnings` | предупреждения экспорта/манифеста | — |

## Рантайм-каркас (`src/remake/`)

- `pack-loader.ts` — `loadRemakePack`, `createMapAssetStore`, `findMissingPackAssets`, `resolveScene` (сцена по id или первая `kind: "title"`).
- `game-loop.ts` — `FixedStepLoop` с шагом 1/60 с и обрезкой долгого кадра (`maxFrameSeconds`, по умолчанию 0.25 с); детерминирован по последовательности `deltaSeconds`.
- `input.ts` — `InputState` (битовая маска), маппинг клавиатуры (стрелки/WASD, Z/X/C, Enter/Space) и стандартного геймпада W3C, DOM-адаптер `attachKeyboardInput`.
- `renderer.ts` — `computeIntegerScale` (целочисленное масштабирование 320×224), `drawScene`/`drawSceneBackground` (Canvas 2D, `imageSmoothingEnabled = false`).
- `sprite-runtime.ts` (7.2) — `createSceneSpriteRuntime` (атласы + изображения + состояния анимаций), `advanceSceneSprites`/`advanceSpriteAnimation` (детерминированный шаг: loop по модулю, non-loop держит последний кадр), `resolveSpriteAnimationFrame`, `sortSceneSprites` (слой → zIndex → порядок), `drawSceneWithSprites` (чёрный фон → слой `back` → фоновая картинка → слой `front`; frame-подпрямоугольник атласа, origin, hflip/vflip через Canvas-трансформации), `computeSpriteHitboxScreenRect`.
- `main.ts` + `index.html` — загрузка встроенного пака, атласов (JSON/PNG из data URL) и анимаций, отрисовка сцены со спрайтами, HUD-строка статуса (игра/сцена/спрайты/шаги/ввод), ошибки показываются в `#error`.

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

## Спрайты, анимации и атласы (Этап 7.2)

1. В конфиге игры добавляется секция `graphics.sprites.<name>`: `tiles` (адрес/формат,
   поддерживаются `none`, `dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`),
   `paletteSegments`, источник кадров `source` (`sat` — сырая таблица SAT в ROM,
   `followLinks`/`count`; или `definitions` — явные SAT-подобные записи), необязательные
   `animations`, `origin`, `hitbox`, `atlasWidth`.
2. `node dist/index.js extract-sprites <rom> [sprite-name]` (или `SpriteExtractorTool` с
   `name: "extract_sprites"`) пишет `extracted/<game>/graphics/sprites/<name>.png` +
   `<name>.json` (формат `spriteAtlasSchema`: frames/origin/hitbox/paletteLine/priority/animations).
3. В `remake` (конфиг игры) можно добавить `sceneSprites: [{ sprite, animation?, x, y, layer?, zIndex?, hflip?, vflip?, playing?, sceneId? }]`;
   `remake <game>` копирует атласы в пак (`assets/sprites/...`, `sprites[]`) и добавляет
   размещения в `scenes[].sprites[]`. Отсутствующие атласы/анимации/спрайты дают `warnings`.
4. `npm run build:web` встраивает PNG+JSON атласов в data URL; рантайм проигрывает анимации
   на фиксированном шаге 1/60 с и рисует спрайты поверх/под фоном с корректными палитрами
   (цвета уже запечены в PNG по paletteLine), flips, origin и hitbox.

Подробности формата SAT и атласа — `knowledge/vdp-registers.md`.

## Ограничения 7.2

- Заглавный экран рендерится как статическое PNG-изображение из пака; спрайты рисуются из
  атласов (7.2), тайлмапы уровней, скролл и коллизии появятся в 7.3.
- Анимации спрайтов задаются в конфиге (`animations`), автоматическое восстановление
  анимаций из игрового кода не реализовано; переключение анимаций логикой — 7.5–7.6.
- Звук в рантайме пока не воспроизводится (MIDI-файл только включён в пак как ассет); FM/PSG-синтез — 7.4.
- Логика включена в пак как исходники TS и граф вызовов без исполнения в рантайме — 7.5–7.6.
- Игровой слой (меню/миссия/победа/поражение) и headless-регрессии — 7.6–7.7; экспорт одной командой — 7.8.
- Добавление новой игры: получить `manifest.json` через `full-reverse`, при необходимости добавить `remake`/`graphics.sprites` в конфиг, выполнить `extract-sprites <rom>`, затем `remake <game>` и `node scripts/build-web.mjs <game>`.
