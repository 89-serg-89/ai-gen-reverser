# Шаг 16.3: графика и уровни (тайлсеты, метатайлы, палитры, спрайты, карты миссий)

- **Дата:** 2026-12-29
- **ROM:** `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen` (1 048 576 байт, SHA-256 `b1bbe73186e0902fa8b2db0f227bf306e3d6a80fe592f927d1aa9d60c0f335ba`); байты ROM/ассетов в отчёт и git не входят
- **Окружение:** Node.js 22.23.4, локальные gitignored артефакты `workspace/extracted/`

## 1. Реализация

- **Контракты:** `packages/contracts/src/remake-graphics.ts` — конфиг `remake.graphics`
  (`levels.<id>`: VDP-кадр, диапазон тайлов VRAM, линии CRAM, plane-слои A/B с
  `offsetX/offsetY/tileBase/transparentColor0/scroll`, коллизия, метатайлы 2×2,
  spawn, превью; `sprites.<id>`: SAT в VRAM `satAddress`, кадры по `satIndex` или
  явным тайлам, анимации, origin/hitbox, `atlasWidth`), JSON-ассет тайлсета
  (`tilesetAssetSchema`: 4bpp `tilesBase64` с проверкой точной длины, палитры,
  метатайлы с проверкой длины слов), манифест `tilesets` v1
  (`tilesetManifestSchema`: уникальные id, безопасные пути, sha256); `types.ts` —
  поле `GameRemakeConfig.graphics`.
- **Extractor:** `services/extractor/src/core/remake-graphics.ts` — `extractRemakeGraphics`
  (VDP-кадр через `runM68kEmulator` + `includeVdpMemory`, ввод из `remake.screens`
  при `useScreensInput` или явных `events`, кэш по `frame|region|events`),
  `buildVdpLevelFromSnapshot` (VRAM-тайлы/nametable → `LevelAsset`, CRAM-палитры,
  превью `renderLevelFrame` → PNG, проверка выхода индексов тайлов), `extractMetatilesFromPlane`
  (уникальные блоки 2×2 из plane-области → метатайлы тайлсета),
  `buildVdpSpriteFromSnapshot` (SAT-запись → RGBA кадр по палитре линии, упаковка
  в PNG-атлас + JSON `spriteAtlasSchema`, анимации). `extract-all` запускает секцию
  при наличии `remake.graphics`, ошибка даёт `failed=true`/код 1.
- **Builder:** `remake-export.ts` читает `graphics/tilesets/tilesets.json`, проверяет
  `game`, sha256, id и метаданные ассета, копирует `assets/tilesets/<id>.json`
  (`kind: "tileset"`), добавляет палитру `tileset_<id>` и `pack.tilesets[]`;
  уровни и спрайты экспортируются существующими путями. `remake-assemble.ts`
  (`data`, `level:<id>`) применяет правки редактора к JSON-ассету уровня
  (`layers/words`, `paletteLines`, `tilesBase64`, `spawn`) с валидацией `parseLevel`
  и пересчётом `bytes`/`sha256` (раньше адресовал метаданные `pack.levels`).
- **Runtime:** `level-renderer.ts` учитывает `pixelOffsetX/Y` слоя; `main.ts`
  (`drawLevelScene`) рисует спрайты level-сцены через `drawSceneSprites` поверх
  тайлового фона до сущностей/проектилей/текстов; `mission1` рендерится в фазе HUD
  (level) из `pack.levels`.
- **Studio:** `studio-edit.ts` — новый `level-tile-pixel` (4bpp-пиксель тайла
  `tileIndex/x/y/colorIndex` → пересчёт `tilesBase64`, слой `data`/`level:<id>`,
  проверки границ); `studio-render.ts` — форма `level-tile-pixel` в `#editor-levels`;
  `studio-client-source.ts`, `studio-assistant.ts` (промпт и enum),
  `scripts/mcp-browser.mjs` (zod-схема) синхронизированы. Существующие
  `palette-color`/`sprite-frame`/`level-cell`/`level-palette-color` работают на
  реальных данных.
- **Dune-конфиг (`workspace/games-configs/dune.json`):** `remake.graphics.levels.mission1`
  (кадр 5900, `useScreensInput: true`, `paletteLines [0,1,2,3]`, `terrain` plane a
  `planeAddress: "0xC000"`/`offsetX: 16`/`pixelOffsetX/Y: 7`, `overlay` plane b
  `planeAddress: "0xE000"`/`transparentColor0: true`/`pixelOffsetX/Y: 7`, метатайлы
  2×2 40×28, превью 320×224), `remake.graphics.sprites`: `unit_infantry` (SAT 9,
  16×16), `unit_raider` (SAT 11, 8×8), `cursor_brackets` (SAT 2/3, 16×32),
  `hud_digits` (SAT 0 — left 16×8, SAT 1 — right 32×8), `minimap` (SAT 5..8, 32×32),
  `minimap_marker` (SAT 4, 8×8) из SAT `0x0F000`; `sceneSprites` размещают 16
  экземпляров на `level_mission1` по координатам SAT; `missile`/`explosion` с
  анимациями сохранены. Стартовая позиция игрока изменена на `y: 104`, чтобы
  `GameRuntime.camera = {0,0}` (раньше было `y: 112` → `camera.y = 8` и сдвиг фона
  на 8 px относительно SAT-спрайтов/превью).
- **Runtime:** `drawLevelScene` рисует спрайты level-сцены `drawSceneSprites` поверх
  тайлового фона до сущностей/текстов; `levelLayerSchema` получил `pixelOffsetX/Y`
  (пиксельный остаток VDP scroll слоя, применяется и к world-, и к HUD-слоям).
  Ограничение: при движении камеры world-спрайты (`unit_infantry`/`unit_raider`)
  остаются экранно-фиксированными (TD-131, этап 17 — юниты как сущности).

## 2. Локальная проверка Dune

- `extractRemakeGraphics` по Dune-конфигу: 1 тайлсет (`mission1`: 2048 тайлов,
  4 палитры, 38 метатайлов 2×2), 1 уровень (`mission1`: 2 слоя 64×32, `offsetX 16`,
  `pixelOffsetX/Y 7`), 6 VDP-спрайтов; `parseTilesetAsset`/`parseTilesetManifestJson`
  проходят.
- Сверка превью `levels/mission1.png` с `graphics/screens/hud.png` (кадр 5900):
  по тайлам/палитрам 0.967453 (69 347 из 71 680 px с допуском 12; отличий 2 333),
  с наложением SAT-спрайтов по `sceneSprites` — 0.9982 (130 отличий из 71 680, все
  в прямоугольниках спрайтов: приоритеты/shadow/raster-нюансы VDP; TD-131).
  Стартовая камера `GameRuntime` — `{0,0}` (игрок `y: 104`), фактический кадр
  `renderLevelFrame`+спрайты совпадает с превью; при движении world-спрайты пока
  экранно-фиксированы (TD-131). Спрайты (`unit_infantry`, `unit_raider`,
  `cursor_brackets`, `hud_digits`, `minimap`, `minimap_marker`) размещены на
  `level_mission1` по координатам SAT (16 экземпляров).
- `exportRemakePack({ game: "dune" })`: `pack.tilesets` 1, `pack.levels` 1,
  `pack.sprites` 8 (`missile`, `explosion`, `cursor_brackets`, `hud_digits`,
  `minimap`, `minimap_marker`, `unit_infantry`, `unit_raider`), `pack.palettes` 3
  (`title`, `tileset_mission1`, `level_mission1`); предупреждений по секциям
  графики нет (остаются прежние 29 предупреждений сборки).

## 3. Гейты (main перед ревью)

- `npm test`: 102 файла passed / 1 skipped; 1247 тестов passed / 17 skipped
  (включая `tests/remake-graphics.test.ts` — 10 тестов, в т.ч. локальный Dune-тест,
  экспорт `tilesets`, негативные ветки, column-major SAT и pixelOffset).
- `npm run typecheck`: pass; `npm run build`: pass; `npm run check:boundaries`: 14/14;
  `npm run docs:check`: `docs/cli.md is up to date`.
- `npm run test:e2e` (Playwright Chromium): 2 файла / 11 тестов passed.

## 4. Процесс

- **Ревьюер:** итерация 1 CHANGES REQUESTED (P1: SAT-спрайты не размещены; визуальное расхождение HUD/кадра; нет тестов экспорта tilesets/негативов), итерация 2 CHANGES REQUESTED (P1: стартовая камера `GameRuntime` `{0,8}` при игроке `y:112` сдвигала фон на 8 px относительно спрайтов/превью), итерация 3 — **APPROVE** (P0/P1 нет; P2 закрыты, TD-130..TD-133 в реестре). Гейты ревьюера: `npm test` pass (102/1 skipped, 1245/17), `typecheck`, `build`, `check:boundaries` 14/14, `docs:check`, `git diff --check`; `test:e2e` — 11 passed по прогону main.
- **Аудитор:** `docs/process/audit-opencode-20261229-165152.md` — P1-1: неверный порядок тайлов SAT-кадров (row-major вместо column-major `tile + col*heightTiles + row`, транпонировались `unit_infantry` 2×2, `cursor_brackets` 2×4, `minimap` 4×4) — исправлено в `services/extractor/src/core/remake-graphics.ts`, добавлен тест с 4 разными тайлами 2×2; локальная сверка композита с `hud.png` после фикса — 0.9982 (130 отличий из 71 680; было 811) — цифры обновлены в отчёте/`knowledge`/`history`/TD-131. P2 аудитора исправлены сразу: `level-tile-pixel` сверяет `colorIndex` с минимальной длиной линии палитры (+тест), `hitbox` больше кадра спрайта — явная ошибка (+тест), семантика `collision.solidTiles` относительно `tileBase` задокументирована в `knowledge/remake-graphics.md`.
- **Безопасность:** `docs/process/security-opencode-20261229-170104.md` — P0/P1 нет. P2-1/P2-2 (outputRoot/symlink-цели API и бюджет/DoS локального CLI `frame` ≤ 60 000 × `runM68kEmulator(maxSteps 1e9)`) — TD-132; P2-3 (нет `.max()` у `tilesetMetatilesSchema.words` до `superRefine`) исправлен сразу (`max(4096*8*8)`), закрытие подтверждено повторной проверкой security; вне зоны безопасности: `0.967453` — это совпадение тайлов/палитры без SAT-спрайтов (верно), `0.9982`/130 — с наложением спрайтов, оба числа согласованы в доке/отчёте/TD-131 (замечание снято).

## 5. P2-триаж (ревьюер/аудитор/безопасность)

- **Исправлено сразу:** P1 аудитора (column-major порядок тайлов SAT + тест 2×2 с 4 разными тайлами); P2 аудитора (`colorIndex` против минимальной длины линии палитры + тест; `hitbox` больше кадра — явная ошибка + тест; семантика `collision.solidTiles` относительно `tileBase` в `knowledge/remake-graphics.md`); P2 ревьюера (1-я/2-я итерации: SAT-спрайты размещены на `level_mission1` + `drawSceneSprites`, `pixelOffsetX/Y` в контракте/рендерере/конфиге, `unit_raider` 8×8, `hud_digits` left 16×8/right 32×8 без hitbox, стартовая камера `{0,0}` (`player.y: 104`) + тест `GameRuntime`, ROADMAP intro, конвенция `plane`/`planeAddress`, ошибка при >4096 метатайлов в defensive-ветке, нормализация ключа кэша, числа сверки, контрактный список `pixelOffsetX/Y`, world/HUD HUD-слои, тесты pixelOffset/export/негативов/Dune-артефактов); P2 безопасности (`.max()` для `metatiles.words`).
- **Вынесено в реестр:** TD-130 (дубли `tilesBase64` tileset/level), TD-131 (остаточные 130 px VDP-приоритетов/shadow и экранно-фиксированные world-спрайты при движении камеры — этап 17), TD-132 (outputRoot/symlink и бюджет эмуляции API `extractRemakeGraphics`), TD-133 (сквозной publish→кадр HUD/level для SAT-спрайта, синхронизационный тест MCP/ассистент-схемы, негативы odd `tileWidth`/короткого `tilesBase64`).
