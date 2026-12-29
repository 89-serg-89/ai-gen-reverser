# Графика и уровни игры (этап 16.3)

Контракт `remake.graphics` и JSON-ассеты тайлсетов превращают реальные тайлы,
метатайлы, палитры, карты миссий и спрайты из VDP-кадра встроенного эмулятора в
редактируемые данные Remake Pack. Studio правит тайл/палитру/спрайт слоями Project,
Builder применяет правки и пересчитывает ассеты, Runtime рисует изменённый уровень.

## Контракты (`packages/contracts/src/remake-graphics.ts`)

- **Конфиг `remake.graphics`** (`remakeGraphicsConfigSchema`, `.strict()`):
  - `levels.<id>` (`vdpLevelConfigSchema`): `source: "vdp"`, `frame` (1..60 000),
    `region` (`ntsc|pal`), `useScreensInput` (взять события из `remake.screens`) или
    явные `events[{frame, buttons[]}]`, `title?`, `tiles { tileStart, tileCount }`
    (диапазон 4bpp-тайлов в VRAM), `paletteLines[]` (линии CRAM 0..3), `layers[]`
    (`id`, `role`, `plane: "a"|"b"`, `planeAddress?`, `width/height` nametable ≤64×32,
    `offsetX/offsetY`, `pixelOffsetX/Y?` — пиксельный остаток VDP scroll -64..64,
    `tileBase?`, `transparentColor0?`, `skipZeroCells?`, `scroll`),
    `collision? { solidTiles?, layer? }` (индексы `solidTiles[]` — относительно
    `tileBase`: как и в `LevelConfig`, из слова вычитается `tileBase`, затем
    проверяется вхождение в `solidTiles`; при `tileBase` не задан — абсолютные
    индексы тайлов), `metatiles? { widthTiles, heightTiles,
    plane, offsetX, offsetY, width?, height? }`, `spawn?`, `preview? { width, height }`.
    В `LevelAsset` слой получает `pixelOffsetX/Y` (если ненулевые); `renderLevelFrame`
    прибавляет их к `offsetX/Y*8` для world- и HUD-слоёв.
  - `sprites.<id>` (`vdpSpriteConfigSchema`): `source: "vdp"`, `frame`, `region`,
    `useScreensInput`/`events`, `satAddress` (байтовый адрес SAT в VRAM, по умолчанию
    `0x0F000`), `frames[{ id, satIndex? | (tile, widthTiles, heightTiles), paletteLine?,
    hflip?, vflip?, originX?, originY? }]`, `animations? { loop, frames[{frame,
    durationMs}] }`, `origin?`, `hitbox?`, `atlasWidth` (по умолчанию 256).
- **JSON-ассет тайлсета** (`extracted/<game>/graphics/tilesets/<id>.json`,
  `tilesetAssetSchema`): `schemaVersion: 1`, `id`, `tileWidth/tileHeight` (по умолчанию
  8×8, `tileWidth` чётная), `tileCount`, `tilesBase64` (длина ровно
  `tileCount*tileWidth/2*tileHeight` байт), `paletteLines[]` (1..4 линии по 1..16
  hex-цветов), `metatiles? { widthTiles, heightTiles, count, words[] }` (слова
  tilemap VDP, длина `count*widthTiles*heightTiles`).
- **Манифест тайлсетов** (`extracted/<game>/graphics/tilesets/tilesets.json`,
  `tilesetManifestSchema`): `schemaVersion: 1`, `format: "tilesets"`, `game`,
  `tilesets[{ id, asset: "graphics/tilesets/<id>.json", tileWidth, tileHeight,
  tileCount, hasMetatiles, sha256 }]` (уникальные `id`, безопасные пути, ≤64),
  `warnings[]`.

## Extractor (`services/extractor/src/core/remake-graphics.ts`)

- `VdpFrameReader` запускает `runM68kEmulator` до кадра с `inputFrames` из событий
  (кэш по `frame|region|events`), снимает VRAM/CRAM (`includeVdpMemory: true`).
- Уровень: тайлы `tileStart..tileStart+tileCount` из VRAM; палитры — выбранные линии
  CRAM (9-битный BBBGGGRRR, нормальная интенсивность); nametable plane A (0xC000) /
  B (0xE000) или `planeAddress`, слова tilemap как есть (при `tileStart > 0`
  выставляется `layer.tileBase`); связка проверяется на выход индексов за тайлсет.
- Метатайлы: уникальные блоки `widthTiles×heightTiles` из выбранной plane-области
  (`extractMetatilesFromPlane`), слова — исходные tilemap-слова VDP.
- Превью уровня рендерится `renderLevelFrame` и пишется `levels/<id>.png`; сам
  `LevelAsset` — `levels/<id>.json`. Тайлсет пишется в `graphics/tilesets/<id>.json`,
  манифест — `graphics/tilesets/tilesets.json`.
- Спрайты: SAT-запись по `satAddress + satIndex*8` (Y/size/link/tile/palette/flips)
  или явный тайл-квадрат; пиксели собираются из VRAM с прозрачным цветом 0 по линии
  CRAM, раскладываются в PNG-атлас (`atlasWidth`), JSON-атлас валидируется
  `parseSpriteAtlas`; при отсутствии `animations` создаётся `default` из всех кадров.
- `extract-all` запускает шаг при наличии `remake.graphics`, результат — в
  `extracted/<game>/{graphics/tilesets,levels,graphics/sprites}`; ошибка секции даёт
  `failed=true`/код 1.

## Builder (`services/builder/src/remake-export.ts`, `remake-assemble.ts`)

- `exportRemakePack` читает `graphics/tilesets/tilesets.json`, проверяет `game`,
  `sha256`, `id` и метаданные ассета, копирует JSON в `assets/tilesets/<id>.json`
  (`kind: "tileset"`), добавляет палитру `tileset_<id>` и запись `pack.tilesets[]`
  с `paletteId`. Уровни (`levels/*.json`) и спрайты (`graphics/sprites/*.json`)
  экспортируются существующими путями (палитра уровня `level_<id>`, сцены
  `kind: "level"`).
- `assembleRemakePack` (`data`, target `level:<id>`) применяет правки редактора
  уровней к JSON-ассету уровня (`layers/words`, `paletteLines`, `tilesBase64`,
  `spawn`), валидирует результат через `parseLevel` и обновляет `bytes`/`sha256`
  ассета; метаданные `pack.levels[]` не подменяются.
- Studio preview (`studio-preview.ts`) применяет те же `data`-правки к копии
  JSON-ассета уровня; `project.json` хранит слой `layer:studio-level`.

## Studio (`services/studio/src/studio-edit.ts`, `studio-render.ts`, `studio-client-source.ts`)

- Редакторы на реальных данных: `palette-color` (`palette:<id>`), `sprite-frame` /
  `sprite-animation-duration` (metadata JSON через слой `assets`),
  `level-cell` (слово tilemap), `level-palette-color`, `level-spawn` и
  `level-tile-pixel` (`tileIndex`, `x`, `y`, `colorIndex` — 4bpp-пиксель тайла в
  `tilesBase64`, слой `data`/`level:<id>`).
- UI: панель `#editor-levels` содержит формы `data-edit-type="level-cell"`,
  `level-tile-pixel`, `level-spawn`, палитру уровня; панели палитр/спрайтов
  работают с реальными `palettes[]`/`sprites[]`; превью — `preview/level/<id>.png`
  и `preview/palette/<id>.png` (hot reload по `rev`).
- `scripts/mcp-browser.mjs` и `studio-assistant.ts` принимают тип
  `level-tile-pixel`; MCP/ассистент валидируют его той же схемой.

## Dune (`workspace/games-configs/dune.json`)

- `remake.graphics.levels.mission1`: кадр 5900 (после сценария `remake.screens`),
  `paletteLines [0,1,2,3]`, слои `terrain` и `overlay` с `planeAddress: "0xC000"` и
  `"0xE000"` (контракт: `plane: "a"` — фиксированный адрес по умолчанию `0xC000`,
  `plane: "b"` — `0xE000`, независимо от аппаратных регистров VDP; для Dune
  plane A/B в регистрах переставлены, поэтому адреса заданы явно; `terrain` имеет
  `offsetX: 16`, `pixelOffsetX/Y: 7`, `overlay` — `transparentColor0: true`),
  метатайлы 2×2 из области 40×28, превью 320×224.
- `remake.graphics.sprites` (SAT `0x0F000`, 6 спрайтов): `unit_infantry` (SAT 9,
  16×16), `unit_raider` (SAT 11, 8×8), `cursor_brackets` (SAT 2/3, 16×32),
  `hud_digits` (SAT 0 — left 16×8, SAT 1 — right 32×8), `minimap` (SAT 5..8,
  32×32 квадранты), `minimap_marker` (SAT 4, 8×8); плюс `missile`/`explosion` с
  анимациями из ROM-конфига `graphics.sprites`. Спрайты размещены
  `remake.sceneSprites` на level-сцене `level_mission1` по координатам SAT;
  `main.ts` рисует спрайты level-сцены (`drawSceneSprites`) поверх тайлового фона до
  сущностей/текстов. Стартовая позиция игрока (`y: 104` при росте 16) даёт
  `GameRuntime.camera = {0,0}`, поэтому фактический кадр фазы level совпадает с
  превью; ограничение: статические world-спрайты (`unit_infantry`/`unit_raider`)
  сейчас экранно-фиксированы при движении камеры (этап 17 — юниты как сущности,
  HUD-спрайты остаются экранными) — TD-131.
- Локальная проверка: `exportRemakePack({ game: "dune" })` даёт `tilesets` 1,
  `levels` 1 (`mission1`, 2 слоя 64×32), `sprites` 8, `palettes` 3
  (`title`, `tileset_mission1`, `level_mission1`), 16 размещений спрайтов на
  `level_mission1`; совпадение превью `levels/mission1.png` с кадром `hud.png`
  (эталон 16.1): 0.967453 (69 347 из 71 680 px с допуском 12; отличий 2 333) по
  тайлам/палитрам, 0.9982 (130 отличий) с наложением SAT-спрайтов; при стартовой
  камере `{0,0}` фактический кадр `renderLevelFrame`+спрайты совпадает с превью;
  остаток 130 px — приоритеты/shadow VDP (TD-131). Уровень рендерится в фазе
  HUD/level (`main.ts` → `renderLevelFrame`), правка
  `level-cell`/`level-tile-pixel`/`level-palette-color`/`sprite-frame` меняет
  кадр/ассет после пересборки.
