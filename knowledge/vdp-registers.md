# VDP Genesis: регистры, спрайты (SAT), тайлмапы и DMA

Справочник для Этапа 7 (браузерный ремейк). Здесь описаны спрайты/SAT (7.2) и базовые
сведения о тайлмапах/скролле/DMA для 7.3. Реализация: `services/extractor/src/core/sprites.ts`,
`services/extractor/src/core/gfx.ts`, `packages/runtime/src/remake/sprite-runtime.ts`.

## Спрайты и Sprite Attribute Table (SAT)

SAT — таблица в VRAM (до 80 записей в H40, до 64 в H32; база задаётся VDP-регистром 5).
В ROM SAT часто лежит как шаблон, который 68k-код копирует в VRAM и обновляет координаты.

Каждая запись SAT — **8 байт** (4 big-endian 16-битных слова):

| Слово | Биты | Поле |
| --- | --- | --- |
| 0 (offset +0) | 8..0 (9 бит) | **Y позиция**: экранная координата = `raw - 128` (значение 128 = строка 0; 0..127 — выше экрана) |
| 1 (offset +2) | 15..8 | **Размер**: `sizeH = (byte >> 2) & 3` (ширина = `sizeH + 1` тайлов), `sizeV = byte & 3` (высота = `sizeV + 1` тайлов); допустимы 1..4 тайла по каждой оси |
| 1 (offset +2) | 6..0 | **Link**: индекс следующей записи в цепочке (7 бит); `0` — конец цепочки. Обычно обход начинается с записи 0 |
| 2 (offset +4) | 15 | **Priority**: 0 — за высокоприоритетными plane-слоями, 1 — перед ними |
| 2 (offset +4) | 14..13 | **Palette line**: 0..3 (какие 16 цветов CRAM использовать) |
| 2 (offset +4) | 12 | **V flip** |
| 2 (offset +4) | 11 | **H flip** |
| 2 (offset +4) | 10..0 | **Tile index**: индекс первого 4bpp-тайла (0..2047) |
| 3 (offset +6) | 8..0 (9 бит) | **X позиция**: экранная координата = `raw - 128` |

Пример: запись 2×1 тайла в (x=20, y=10), палитра 1, hflip, priority=1, tile=2:

```text
word0 = (10 + 128) & 0x1FF = 0x008A           ; Y=10
word1 = ((2-1)<<2 | (1-1)) << 8 | link         ; sizeH=1, sizeV=0, link=0 -> 0x0400
word2 = 0x8000 | (1<<13) | (1<<11) | 2        ; priority | palette1 | hflip | tile2 = 0xA802
word3 = (20 + 128) & 0x1FF = 0x0094           ; X=20
```

### Порядок тайлов и отрисовка

- Тайлы спрайта хранятся в tileset (4bpp, 32 байта на тайл) и идут **по столбцам**:
  сначала сверху вниз в первом столбце, затем следующий столбец вправо
  (`tile = tileIndex + col * heightTiles + row`). Это отличается от tilemap,
  где индексы идут построчно.
- Цвет с индексом 0 в спрайте всегда **прозрачен**; цвета 1..15 берутся из выбранной
  палитровой линии CRAM (`paletteLine`).
- **H/V flip** применяются к изображению спрайта целиком (VDP сам выбирает
  зеркальные тайлы/строки); при сборке атласа достаточно зеркалить итоговый кадр.
- Палитровые линии: CRAM содержит 4 линии по 16 цветов (64 слова). Формат слова:
  `0000 BBB0 GGG0 RRR0`, по 3 бита на канал.
- VDP рисует спрайты в порядке цепочки (первый в цепочке — поверх следующих) и имеет
  аппаратные лимиты: 20 спрайтов и 320 пикселей на строку (H40), 16/256 в H32;
  спрайты с `X=0` вызывают sprite masking. В ремейке эти лимиты не обязательны,
  но порядок слоёв/приоритет полезно сохранять.

### Формат спрайт-атласа ремейка (Этап 7.2)

Извлечённый спрайт (один или несколько SAT-кадров) сохраняется в
`workspace/extracted/<game>/graphics/sprites/<name>.png` + `<name>.json`.
JSON валидируется `spriteAtlasSchema` (`packages/contracts/src/remake-pack.ts`):

```json
{
  "schemaVersion": 1,
  "name": "unit",
  "image": "unit.png",
  "imageWidth": 64,
  "imageHeight": 32,
  "frames": [
    {
      "id": "frame_0",
      "x": 0, "y": 0, "width": 16, "height": 16,
      "originX": 8, "originY": 16,
      "hitbox": { "x": 2, "y": 4, "width": 12, "height": 12 },
      "paletteLine": 0,
      "priority": false
    }
  ],
  "animations": {
    "idle": {
      "loop": true,
      "frames": [
        { "frame": "frame_0", "durationMs": 150 },
        { "frame": "frame_1", "durationMs": 150 }
      ]
    }
  }
}
```

- `frames[]` — прямоугольники в PNG-атласе; `originX/originY` — точка привязки
  (спрайт рисуется в `placement.x - originX`, `placement.y - originY`);
  `hitbox` — прямоугольник в локальных координатах кадра; `paletteLine` и
  `priority` — из SAT-записи.
- `animations` — именованные последовательности кадров с длительностями;
  `loop: false` удерживает последний кадр. Если анимации не заданы, создаётся
  `default` из всех кадров.
- В паке ремейка `sprites[]` хранит ссылки `{ id, asset (PNG), metadata (JSON), width, height, animations[] }`,
  а `scenes[].sprites[]` — размещения `{ spriteId, animation?, x, y, layer: "back"|"front", zIndex, hflip, vflip, playing }`.

### Конфиг извлечения `graphics.sprites.<name>`

```json
{
  "tiles": { "address": "0x4000", "format": "none", "count": 16 },
  "paletteSegments": [{ "address": "0x5000", "paletteCount": 2 }],
  "source": { "type": "sat", "address": "0x6000", "followLinks": true },
  "animations": {
    "idle": { "loop": true, "frames": [{ "index": 0, "durationMs": 150 }] }
  },
  "origin": { "x": 8, "y": 16 },
  "hitbox": { "x": 2, "y": 4, "width": 12, "height": 12 },
  "atlasWidth": 256
}
```

- `tiles.format` поддерживает `none`, `dune-lzss`, `dune-lzss-list`, `kosinski`,
  `nemesis`, `enigma` (те же декодеры, что у заглавного экрана).
- `source.type: "sat"` читает сырую таблицу SAT из ROM (8 байт/запись). По умолчанию
  идёт по link-цепочке от записи 0; `followLinks: false` + `count` читает записи
  подряд; циклы и выход за границы таблицы — ошибка.
- `source.type: "definitions"` задаёт SAT-подобные записи явно (`tile`, `widthTiles`,
  `heightTiles`, `x`, `y`, `paletteLine`, `hflip`, `vflip`, `priority`, `link`) —
  удобно для игр (включая Dune), где таблица спрайтов собирается кодом.
- `animations[].frames[].index` ссылается на индекс SAT-записи (или позицию в `definitions.entries`);
  кадр в атласе получает id `frame_<index>`.

## Тайлмапы, скролл, уровни и коллизии (Этап 7.3)

- Plane A / Plane B / Window — nametable-слои по 32×32 (или 64×32/32×64/64×64)
  ячеек; базы plane A/B задают регистры VDP 2 и 4, размер — регистр 16.
- Слово tilemap: биты 10..0 — индекс тайла (в 4bpp-режиме — `word & 0x7FF`),
  биты 12..11 — hflip/vflip, биты 14..13 — palette line, бит 15 — priority.
- Горизонтальный скролл — таблица HScroll в VRAM (по 16-битному слову на строку/полосу),
  вертикальный — VSRAM; значения в пикселях, применяются к координатам plane
  (положительный HScroll сдвигает плоскость вправо: `worldX = (screenX - scroll) mod ширина`).
  Параллакс делается разными коэффициентами скролла для plane A/B.
- HInt/VInt прерывания (регистры 0, 10) позволяют менять скролл по строкам (raster effects).

### Конфиг `levels.<name>` и формат ассета уровня

```json
{
  "sceneId": "mission",
  "title": "Mission 1",
  "music": "mainTheme",
  "tiles": { "address": "0x4000", "format": "none", "count": 64 },
  "paletteSegments": [{ "address": "0x5000", "paletteCount": 4 }],
  "layers": [
    {
      "id": "background",
      "role": "background",
      "plane": { "address": "0x6000", "format": "dune-lzss-list", "width": 64, "height": 32,
                 "offsetX": 0, "offsetY": 0, "tileBase": 0, "transparentColor0": false },
      "metatiles": { "widthTiles": 2, "heightTiles": 2, "address": "0x6100", "format": "none", "count": 16 },
      "scroll": { "factorX": 0.5, "factorY": 0.5, "autoX": 0, "autoY": 0, "wrapX": true, "wrapY": false }
    },
    {
      "id": "foreground",
      "role": "foreground",
      "plane": { "address": "0x6200", "format": "dune-lzss-list", "width": 64, "height": 32,
                 "transparentColor0": true },
      "scroll": { "factorX": 1, "factorY": 1, "wrapX": true, "wrapY": false }
    }
  ],
  "collision": { "layer": "background", "solidTiles": [1, 2, 3], "treatEmptyAsSolid": false },
  "paletteCycles": [{ "paletteLine": 0, "start": 1, "end": 3, "speedMs": 100, "reverse": false }],
  "hud": {
    "widthTiles": 40, "heightTiles": 28,
    "font": { "firstChar": 32, "table": [null, null, null, null, null], "advanceTiles": 1, "lineHeightTiles": 1 },
    "texts": [{ "text": "SCORE 000", "x": 2, "y": 2, "paletteLine": 1 }]
  },
  "spawn": { "x": 0, "y": 0 },
  "viewport": { "widthTiles": 40, "heightTiles": 28 }
}
```

- `layers[].plane.format`: `none` (сырые слова, `height` обязателен), `dune-lzss` (LZSS-поток со
  словами tilemap), `dune-lzss-list` (`decodeDunePlaneStream`: чанки с длиной/указателем или
  inline-данные — формат plane-слоёв Dune), `kosinski`, `nemesis`, `enigma`. `height` можно
  опустить для сжатых потоков — вычисляется как `words.length / width`.
- `tileBase` вычитается из индекса тайла; ячейки `word == 0` и вне плоскости при этом
  прозрачны. `transparentColor0` делает цвет 0 прозрачным (нижние слои видны сквозь).
- `metatiles`: plane-слова — индексы метатайлов (`word & 0x7FF`), таблица метатайлов —
  поток слов `widthTiles*heightTiles` на метатайл; экстрактор разворачивает слой в полную
  сетку тайлов (размеры/offsets умножаются на размер метатайла).
- `scroll`: `factorX/factorY` — параллакс-множители камеры (0 — экранный слой, 1 — мир),
  `autoX/autoY` — автопрокрутка в px/s, `wrapX/wrapY` — зацикливание слоя.
- `role: "hud"` (или `hud`-секция) — экранный слой поверх всех, не зависящий от камеры.
  `hud.font` задаёт таблицу глифов: `tileOffset` (`tileOffset + (code - firstChar)`) или
  явную `table` (`table[code - firstChar] = индекс тайла | null`); пробел и `null`
  пропускаются. Экстрактор собирает из `texts` слой `hud` с `skipZeroCells: true`.
- `collision`: сетка `width×height` (тайлы выбранного слоя) с `solid[]` row-major;
  `solidTiles` — какие индексы тайлов (после `tileBase`) считаются твёрдыми, без списка —
  любой непустой `word`; `treatEmptyAsSolid` — считать и пустые ячейки твёрдыми.
- `paletteCycles`: вращение цветов `start..end` палитровой линии с шагом `speedMs`
  (обратное — `reverse: true`).

Ассет уровня (`workspace/extracted/<game>/levels/<name>.json`, валидируется `levelSchema`
в `packages/contracts/src/remake-pack.ts`) хранит: `widthTiles/heightTiles/tileWidth/tileHeight`,
`tileCount`, `tilesBase64` (4bpp тайлы, 32 байта/тайл), `paletteLines` (hex-цвета),
`layers[]` (`id`, `role`, `width`, `height`, `words[]`, `offsetX/offsetY`, `tileBase?`,
`transparentColor0`, `skipZeroCells`, `scroll`), `collision?`, `paletteCycles[]`, `spawn?`.
Рядом пишется `<name>.png` — превью стартового кадра (камера = `spawn`, время 0).

### Рантайм уровня (7.3)

- `packages/runtime/src/remake/level-renderer.ts` — программный детерминированный рендер кадра в RGBA:
  слои в порядке `background → foreground → hud`, тайлы 8×8 с flips, палитровыми линиями и
  прозрачным 0; камера умножается на `factor` слоя, добавляются `offset` и `auto * time`,
  `wrap` зацикливает координаты; `applyPaletteCycles` вращает цвета линий по `timeMs`.
- `packages/runtime/src/remake/level-runtime.ts` — `createLevelRuntime` (viewport/камера/spawn),
  `advanceLevelRuntime(dt, inputMask)` (время + камера стрелками/WASD, clamp к границам
  уровня), `renderLevelRuntime`, коллизии `isSolidLevelTile`/`isSolidLevelPixel`/
  `levelRectCollides`/`moveLevelRect` (пошагово ≤1 px, раздельно по X и Y).
- В паке: `levels[] = { id, sceneId?, title, width, height, asset }` (размеры в пикселях),
  `scenes[].levelId` связывает сцену с уровнем (`background` при этом необязателен);
  палитра уровня добавляется в `palettes[]` как `level_<name>`.
- В браузере `main.ts` рендерит кадр уровня в offscreen canvas (`putImageData`) и рисует
  спрайты сцены поверх (`drawSceneSprites`); управление камерой — стрелки/WASD или геймпад.

## DMA (кратко, для 7.3)

- VDP DMA переносит данные из 68k-памяти/ROM в VRAM/CRAM/VSRAM: регистры 19–20
  (длина в словах), 21–23 (источник и тип: 68k→VDP, fill, copy).
- В статическом ROM шаблоны SAT/тайлмапов, как правило, лежат рядом с кодом,
  который делает DMA; экстракторы читают их напрямую из ROM по адресам конфига.
- В браузерном ремейке DMA не эмулируется: экстракторы декодируют данные в
  PNG/JSON-ассеты пака, а рантайм работает только с паком.

## Ограничения 7.2–7.3

- Извлекаются статические кадры (SAT/definitions) и заданные в конфиге анимации;
  анимации, вычисляемые игровым кодом (mappings + скрипты), пока не выводятся
  автоматически — их нужно описать в `animations`.
- Рантайм рисует спрайты и тайловые слои без аппаратных лимитов VDP (20 спрайтов/320
  пикселей на строку, окно/спрайт-маскинг, растровые HInt-эффекты, приоритет plane по
  биту 15 не моделируется — порядок задают роль слоя и порядок в `layers[]`).
- Палитровые циклы применяются к линиям уровня целиком (перерисовка кадра); вспышки
  экрана/затемнение через CRAM и DMA-анимации не моделируются.
- Сложные форматы спрайтов/уровней конкретной игры (Dune) подключаются через
  `definitions`, `metatiles`/`levels` и существующие декодеры сжатия; автоопределение
  адресов уровней и формата — нет.

## Этап 9.3: исполняемая модель VDP (эмулятор и оракул)

Для проверки гипотез и сверки с эталоном аппаратный VDP реализован в
`packages/runtime/src/core/vdp.ts` (`GenesisVdp`, `renderVdpFrame`,
`packCramWord`/`unpackCramWord`, `vdpColorToRgb`; Extractor реэкспортирует через
`services/extractor/src/core/vdp.ts`): регистры 0..23 (включая HInt-счётчик
`reg10` и HScroll-маски `reg11 & 3`, 2-cell VScroll `reg11 & 4`, H40/`reg12 & 1`,
shadow/highlight `reg12 & 8`), VRAM 64КБ/CRAM 64×9 бит/VSRAM 40 слов, порты
data/control/status/HV, DMA (68k→VDP с 128-КБ окном, fill, copy), H/V-счётчики,
VBlank (IRQ уровня 6) и HBlank (IRQ уровня 4), растеризация активной области
(320/256×224/240) из состояния: плоскости A/B, H/V-scroll, окно (split X/Y,
полная строка/полоса), SAT со спрайтами (лимиты 20/16 на строку, 320/256 пикселей,
маска X=0, overflow/collision), приоритеты слоёв, shadow/highlight и left-column
blanking. Модель подключена к `GenesisMemory`/`runM68kEmulator`/`EmulatorStateTool`
и CLI `render-vdp`; с 12.1 — снимки `vdp-state` v1, палитровые циклы, Canvas 2D
backend и golden-сверка `vdp-golden` с оракулом (`knowledge/vdp-renderer.md`).
Подробности и ограничения (приближённые такты/HV-тайминг;
Z80/YM2612/SN76489/DAC и handshake 68k↔Z80 реализованы на этапе 9.4 —
`render-audio`/`captureAudio`) — `knowledge/emulator.md`.
