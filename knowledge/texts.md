# Тексты и шрифт игры (этап 16.2)

Контракт `texts` v1 превращает строки ROM и глифы игры в редактируемую таблицу
`RemakePack.texts[]` и шрифт `RemakePack.fonts[]`; Studio правит строки слоем
Project `data`, Builder переносит их без правки кода, Runtime рисует текст
шрифтом игры.

## Контракты (`packages/contracts/src/texts.ts`, `remake-pack.ts`)

- **Конфиг извлечения** (`workspace/games-configs/<game>.json` → `remake.texts`,
  `textExtractConfigSchema`, `.strict()`):
  - `font`: `source: "rom" | "vdp"`, `firstChar` (по умолчанию 32), `glyphCount`
    (95), `width`/`height` (8×8, width чётная), `bitDepth` (1|4, для `rom`),
    `advance`/`lineHeight` (по умолчанию width/height), `paletteLine` (0..3 для
    `vdp`), `palette` (16 hex-цветов; для `rom` — задаётся, для `vdp` — override
    палитры CRAM), `region?` (`ntsc|pal` для `vdp`, по умолчанию `ntsc`). `rom`
    требует `address` (таблица тайлов), `vdp` — `frame` и `tileBase` (индекс
    первого тайла в VRAM; поддерживаются только 8×8).
  - `strings`: `minLength` (4), `maxLength` (512), `maxStrings` (512), опционально
    `includeAddresses[]` — принудительно включить строки по адресам.
  - `overlays[]` (до 64): `sceneId`, `textAddress`, `x`, `y`, `uppercase?`,
    `wrapWidth?`, `clear? { x, y, width, height, color }`, `description?` —
    размещение строки на сцене пака шрифтом игры.
- **Манифест извлечения** (`extracted/<game>/texts/texts.json`, `texts` v1,
  `textsManifestSchema`): `game`, `font { id, asset:"texts/font.json", width,
  height, firstChar, glyphCount, advance, lineHeight }`, `strings[] { id, address,
  text }`, `overlays[] { sceneId, textId, x, y, uppercase, wrapWidth?, clear?,
  description? }`, `warnings[]`. Уникальные `strings[].id`/`address`; overlay ссылается на
  существующий `textId`; на одну сцену — не более 32 overlays (лимит
  `scenes[].texts`), всего до 64.
- **JSON-ассет шрифта** (`texts/font.json`, `remakeFontAssetSchema`): `id`,
  метаданные шрифта, `palette` (ровно 16 `#RRGGBB`), `tilesBase64` — 4bpp-глифы
  (2 пикселя на байт, старший nibble — левый пиксель; длина
  `glyphCount * width * height / 2` байт).
- **Remake Pack**: `fonts[] { id, asset, width, height, firstChar, glyphCount,
  advance, lineHeight }`, `texts[] { id, address?, text }`,
  `scenes[].texts[] { textId, fontId?, x, y, uppercase, wrapWidth?, clear? }`
  (`fontId` обязателен, если в паке несколько шрифтов; по умолчанию первый).
  `asset kind: "font"`. Native-сцена не допускает текстовых оверлеев; ссылки
  `textId`/`fontId` валидируются.
- **ID строк**: `text_0x<ADDR>` (6 hex-цифр, верхний регистр), например
  `text_0x0173FC`; `address` — исходный адрес строки в ROM.

## Extractor (`services/extractor/src/core/texts.ts`)

`extractTexts(rom, { game, config, outputDir, region? })` детерминированно пишет
`outputDir/font.json` и `outputDir/texts.json`:

- `source: "rom"`: 4bpp-тайлы копируются с `address`; 1bpp-тайлы
  (`bitDepth: 1`) конвертируются в канонические 4bpp-глифы (0/1).
- `source: "vdp"`: запускается `runM68kEmulator` до `frame` (обязателен
  `frame-limit`, иначе ошибка), из `vramBase64` берутся тайлы
  `tileBase..tileBase+glyphCount-1`, палитра — из `cramBase64` линии
  `paletteLine` (9-битный BBBGGGRRR, normal intensity).
- Строки: скан ROM (до 8 МиБ) на null-terminated ASCII-серии `minLength..maxLength`
  с эвристикой (≥2 букв, доля букв среди не-пробелов ≥0.65; отклоняются
  символы `\`, `|`, `<`, `>`, `^`, `~`, `` ` ``, `{`, `}`); дополнительно
  принудительно читаются `includeAddresses` и
  `textAddress` из `overlays`. Ошибки битого адреса/непечатаемых байт — явные
  исключения. При превышении `maxStrings` принудительные строки сохраняются,
  остальные усекаются с warning.
- `extract-all` запускает шаг при наличии `remake.texts` (каталог
  `workspace/extracted/<game>/texts/` через `resolveExtractedOutputPath`), лог
  `Texts saved: ...`; ошибка секции даёт `failed=true`/код 1.
- Тесты — `tests/texts.test.ts` (1bpp/vdp, forced-адреса, негативы, пайплайн).

## Builder (`services/builder/src/remake-export.ts`)

При наличии `texts/texts.json` Builder проверяет манифест/шрифт (`game`, `id`),
копирует `font.json` в `assets/texts/font.json` (`kind: "font"`), переносит
`fonts[]`/`texts[]` в пак и добавляет `overlays[]` в `scenes[].texts` (если сцены
нет — warning). Ошибки манифеста/шрифта дают warning и пропуск секции. Правки
строк живут в Project `data` (`targetId: text:<id>`, `path: text`), поэтому Base
Pack остаётся неизменным; `assembleRemakePack` и Studio preview применяют их
одинаково. Перебазирование (`project-rebase.ts`) валидирует `text:`/`font:`.

## Runtime (`packages/runtime/src/remake/font-renderer.ts`, `main.ts`)

- `parseRemakeFontAssetJson` загружает шрифт из `store` по `fonts[].asset`.
- `drawRemakeText`/`drawSceneTexts` рисуют пиксели глифов через `fillRect`
  (`palette[colorIndex]`, индекс 0 прозрачный), поддерживают `uppercase`,
  перенос по словам `wrapWidth` (в пикселях через `advance`), `clear`-прямоугольник;
  системные шрифты не используются.
- `rasterizeRemakeText` возвращает RGBA-буфер — используется Studio для
  PNG-превью строк и тестами.

## Studio (`services/studio/src/studio-edit.ts`, `studio-workspace.ts`, `studio-render.ts`)

- `StudioEdit` типа `text-value { textId, text }` создаёт/обновляет change слоя
  `layer:studio-text` (`kind: "data"`, `targetId: text:<id>`, `op: "set"`,
  `path: "text"`), проходит сухой прогон `applyStudioProjectPreview`.
- Снимок `StudioWorkspaceSnapshot.tree.data` содержит `texts[] { id, address?,
  text, previewUrl }` и `fonts[]`.
- Панель `#editor-texts` (`data-editor="text"`) показывает строки и форму
  `data-edit-type="text-value"`; `studio-client.js` отправляет `text-value` в
  `/api/edit`.
- `GET /studio/<game>/preview/text/<id>.png` рендерит строку шрифтом игры
  (`renderStudioTextPreviewPng`).
- Dune-конфиг (`workspace/games-configs/dune.json`): шрифт `source: "vdp"`,
  `frame: 2200`, `tileBase: "0x0480"`, `firstChar: 32`, `glyphCount: 95`,
  `paletteLine: 2`; overlays на сцене `menu` для строк `START GAME` (0x0173FC),
  `OPTIONS` (0x017407), `TUTORIAL` (0x01740F) с чёрной подложкой `clear`.
