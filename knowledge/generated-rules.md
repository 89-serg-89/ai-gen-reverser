# Автогенерация правил и данных без адаптеров под игру (Этап 14.3)

Модули:

- `packages/contracts/src/generated-rules.ts` — браузерно-безопасный контракт отчёта `generated-rules` v1 (zod): `GENERATED_RULE_KINDS`, `GENERATED_DATA_KINDS`, `GENERATED_RULE_SUBSYSTEMS`, `generatedRuleSchema`, `generatedDataItemSchema`, `generatedRulesSourcesSchema`, `generatedRulesSummarySchema`, `generatedRulesReportSchema`, `parseGeneratedRules`/`parseGeneratedRulesJson`/`validateGeneratedRules`/`stringifyGeneratedRules`/`computeGeneratedRulesHash`, `GeneratedRulesValidationError`.
- `services/extractor/src/core/generated-rules.ts` — детерминированный движок `generateRules(rom, options)`, `GeneratedRulesError`.
- `services/studio/src/games/index.ts` — единый обобщённый адаптер (`createGameSlice` → `createGenericSlice`, `createGameDemoScript`); адаптеров под конкретную игру (`games/dune/`) больше нет, ветвлений по id игры нет.

Движок не использует LLM и не содержит игровых ветвлений: правила и данные выводятся из авторазборщиков и ROM, а ручные `GameConfig`/`GameplayAsset` накладываются поверх как явные патчи с высоким приоритетом.

## CLI

```bash
node dist/index.js generate-rules <rom-path> [output-path] \
  [--game-config <path>] [--gameplay <path>] [--markup <path>] \
  [--lifted <path>] [--code-map <path>] [--data-map <path>] [--id <id>] \
  [--max-tables n] [--max-constants n] [--max-entities n] [--max-entry-points n]
```

- ROM и JSON-входы (`--game-config`, `--gameplay`, `--markup`, `--lifted`, `--code-map`, `--data-map`) — только из `workspace/` (`resolveExistingInsideWorkspace` + symlink/realpath-проверка); выходы — только внутри `workspace/extracted/` (path-guard + symlink-проверка, расширение `.json`).
- По умолчанию отчёт пишется в `workspace/extracted/<game>/gameplay/generated-rules.json`, а готовый `gameplay.json` — рядом (`workspace/extracted/<game>/gameplay/gameplay.json`). Если задан позиционный `output-path`, отчёт пишется туда, а `gameplay.json` — в тот же каталог. Именем `gameplay.json` отчёт называть нельзя (защита от перезаписи).
- `--id` — slug игры (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`), по умолчанию slug из имени ROM-файла (как в `lift-ir`/`migrate-subsystems`); при отсутствии `--id` в API — `rom_<sha256[0..8]>`.
- `--code-map`/`--data-map` принимают готовые отчёты `code-map`/`data-map` v1; иначе `generateRules` строит их статически из ROM (`fuzz: false`) — быстро и детерминированно.
- `--markup` принимает `mutability-markup` v1 (или его `markup`/BasePack.markup), `--lifted` — `lifted-program` v1 (валидируется `parseLiftedProgram`), `--game-config` — `GameConfig`, `--gameplay` — `GameplayAsset` v1 или `GameplayConfig`.
- Лимиты: `--max-entities` (32), `--max-tables` (16), `--max-constants` (64), `--max-entry-points` (16); строки таблиц читаются из ROM с ограничением 256 на таблицу.
- Код возврата: 0 — отчёт и `gameplay.json` записаны; 1 — ошибка входа/валидации/записи.
- `extract-all` вызывает движок автоматически после `lift-ir` (с `config`, ручным `gameplay.json`, `mutability_markup` и `lifted`), пишет `extracted/<game>/gameplay/generated-rules.json` + `gameplay.json`, после чего `exportRemakePack` переносит `gameplay.json` в Remake Pack как `logic.gameplay`.

## Что генерируется

1. **Сущности (`gameplay.entities`)** — из `markup.entities` (роль/фракция по `kind`, имени и `gameplayType`: `player`/`enemy`/`item`/`projectile`/`neutral`), с дефолтными статами по роли (`hp`, `damage`, `speed`, `collectible` и т. п.) и спрайтом из `config.graphics.sprites`/`markup.spriteId`, если имя совпадает. При отсутствии player-сущности добавляется минимальный fallback `player` (`confidence: low`, evidence `fallback:no-player-entity`).
2. **Размещения (`gameplay.initialState.entities`)** — ручные (если `gameplay`/`config` задают непустой список) либо детерминированные: игрок в `level.spawn` (по умолчанию `48,112`), по 2 копии каждого врага правее и ниже в пределах арены (`viewport` 320×224 или `level.width/height`).
3. **Правила (`gameplay.rules` + `rules[]`)** — игрок (первая player-сущность или `rules.player`), победа (`defeat all enemies` / `collect all items` / `reach goal` по составу сущностей), поражение (`player dead` или `player dead or timeout` при найденном `missionMs`), миссия (`missionMs` из ручных переменных/констант или `threshold`-правила `data-map` с таймерным именем функции), спавн. В `rules[]` каждое правило имеет `id` (`rule:<...>`), `kind` (`entity|player|victory|defeat|mission|spawn|subsystem`), `subsystem`, `description`, `parameters` (только примитивы), `confidence`, `evidence[]`. При переданном `lifted` добавляются агрегированные правила `rule:subsystem:<id>` по подсистемам.
4. **Таблицы (`gameplay.tables`)** — из `data-map` кандидатов: `entrySize = recordStride`, поля `value`/`valueN` по `encoding` (`u8`/`u16be`/`u32be`), `count` ограничивается размером ROM и `limits.maxTableRows` (по умолчанию 256); строки читаются `extractDataTable`, поэтому в `gameplay.tables[]` попадают реальные значения из ROM. Некорректные/пересекающие границу ROM кандидаты пропускаются.
5. **Константы (`gameplay.constants`)** — ручные + числовые `data-map.rules` (`threshold_<value>`, `mask_<value>`, `modifier_<value>`, `constant_<value>`), с `confidence`/`evidence`. Авто-константы дедуплицируются по смыслу `(role, value)`: если ручная/уже добавленная константа с тем же значением и тем же role-префиксом есть, суффикс `_2` не создаётся.
6. **Entry points (`gameplay.entryPoints`)** — ручные (`entryPoints` config/gameplay) + авто по именам/описаниям функций из `code-map`/`markup`/`lifted`: `input` (контроллер), `vblank`, `loop`, `entry/init/boot`, `menu`, `audio`, `hud`, `ai`, `movement`, `combat`, `render`, `map`, `update`; при отсутствии совпадений — первый найденный код как `entry` (`low`). Приоритет имён: markup/lifted > code-map. Авто-entry point с той же ролью и адресом, что уже есть в `entryPoints`, пропускается (без `_2`).
7. **Тексты** — `data-map.texts` попадают только в `data[]` (kind `text`, превью до 120 символов) как метаданные, без байтов ROM.

Ручные патчи (`config`, `gameplay`): сущности/таблицы/константы/entryPoints с тем же id/именем заменяются, недостающие добавляются; непустой список стартовых размещений заменяет авторазмещения; поля `rules` переопределяются по одному (строки ограничиваются 500 символами); `initialState.variables` сливаются. Всё ручное получает `confidence: high` и evidence `<source>:...`. Исключение — **нетронутый автогенерат**: `GameplayAsset` с `provenance { format: "generated-rules", generatorVersion, gameplayHash }`, у которого `gameplayHash` совпадает с SHA-256 канонического JSON без `provenance`, движок не считает ручным патчем (не повышает confidence и не плодит дубли); если файл отредактирован руками, хеш не совпадает и он применяется как патч. Это делает повторный `generate-rules`/`extract-all` идемпотентным, в т. ч. при передаче собственного `gameplay.json` обратно.

## Формат отчёта (`format: "generated-rules"`, `schemaVersion: 1`)

- `game`, `rom { size, sha256 }` (путей и байтов ROM нет);
- `sources { codeMap, dataMap, markup, lifted, config, manualGameplay }` — что применено и сколько элементов взято; `provided` у `codeMap`/`dataMap` — был ли отчёт передан явно (иначе движок строит статический из ROM), у `manualGameplay` — применён ли ручной патч (автогенерат с совпавшим `provenance` не считается);
- `rules[]` — правила (см. выше), `data[]` — зеркало данных с evidence: `entity`, `placement`, `table`, `constant`, `entry-point`, `text` (`id` = `data:<kind>:<name>`, `name`, опционально `address`, `details` — только примитивы, `confidence`, `evidence[]`);
- `gameplay` — валидированный `GameplayAsset` (`GameplayAsset` v1, `gameplayAssetSchema`) с `provenance` (`format: "generated-rules"`, `generatorVersion`, `gameplayHash` = SHA-256 канонического JSON без `provenance`; поле необязательное и Runtime не влияет);
- `summary`: `rules`, `data`, `entities`, `placements`, `tables`, `constants`, `entryPoints`, `texts`, `highConfidence`, `mediumConfidence`, `lowConfidence`, `warnings`;
- `warnings[]`, `contentHash` (SHA-256 канонического JSON без `contentHash`).

Валидатор проверяет `game === gameplay.game`, уникальность id правил/данных (`rule:`/`data:`), соответствие количества данных каждого вида полям `gameplay`, сводку (включая confidence по `rules + data`), `contentHash`.

## Связь с Runtime/Studio

- Studio `createGameSlice(context)` всегда вызывает `createGenericSlice(context)` (без ветвлений `dune`/`generic`); `createGameDemoScript(game)` возвращает один и тот же детерминированный demo-скрипт для любой игры.
- `createGenericSlice` читает `gameplay.entities/initialState/rules/constants` и `pack` (сцены/музыка/уровни); сгенерированный `gameplay.json` полностью её питает: победа/поражение/миссия/цели, сущности и размещения, таблицы/константы доступны модам и Studio.
- Runtime не менялся: `RemakePack.logic.gameplay` уже загружается `main.ts` и `studio-headless.ts`; адаптеры игр удалены из `services/studio/src/games/`.

## Ограничения

- Эвристики, а не доказанная семантика: роли/фракции и статы сущностей, формулировки победы/поражения, `missionMs`, имена entry points и колонки таблиц могут требовать ручного патча; всё это помечено `confidence`/`evidence`.
- Без `--markup`/`--config`/`--gameplay` генерируется минимальный fallback (один игрок `player`, `reach goal`), а не полноценная игра; для неразмеченной игры ценность дают таблицы/константы/entry points из `data-map`/`code-map`.
- Статические `code-map`/`data-map` без fuzz видят только статические ссылки/индексации; сложные таблицы со stride/нестандартным индексом и динамические ветви могут не попасть. `data-map`-таблицы ограничены `maxTableRows=256` и простыми полями по `elementSize`.
- В `gameplay.constants` попадают только числовые правила; строковые/сложные формулы не восстанавливаются. Тексты — только метаданные в `data[]`, не в `GameplayAsset`.
- Ручной `gameplay`/`config` имеет приоритет, но не удаляет авто-данные с другими id (кроме стартовых размещений); это осознанная семантика «патч поверх автогенерации».
- `provenance` в `gameplay.json` — метка автогенерации; после ручного редактирования файла хеш перестаёт совпадать, и такой файл при следующем запуске применяется как явный патч (все его сущности/таблицы/размещения получают `high`).
- Явно переданные `--code-map`/`--data-map` неверной формы — ошибка (`GeneratedRulesError`), а не молчаливый fallback на статический анализ; `--lifted` валидируется `parseLiftedProgram`.
- Отчёт и `gameplay.json` — локальные производные данные в gitignored `workspace/extracted/`; ROM-пути и байты ROM в отчёт не пишутся.
