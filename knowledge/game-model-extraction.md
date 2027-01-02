# Извлечение игровой модели из таблиц ROM (этап 17.2)

Экстрактор `services/extractor/src/core/game-model-extract.ts` (`extractGameModel`) собирает
из ROM реальные данные игры в контракт `game-model` v1 (`workspace/extracted/<game>/game-model/game_model.json`)
и отчёт `game-model-extraction` v1 (`extraction.json`) с `evidence`/`confidence` по каждому
извлечённому элементу. Общий код без ветвлений по id игры; всё игровое — в
`workspace/games-configs/<game>.json` (`remake.gameModel`). Контракт конфига/отчёта —
`packages/contracts/src/game-model-extraction.ts` (`.strict()`-схемы, лимиты, все
`evidence`/`confidence`).

## Конфиг `remake.gameModel`

- `dataMap?: false | { maxTables?, maxTexts?, maxRules?, minTextLength?, maxTableSpanBytes?,
  maxStaticTableElements?, fuzz? }` — параметры `data-map` (по умолчанию запускается
  `analyzeRomDataMap` со статикой; `false` отключает). В отчёт попадает сводка `dataMap`,
  а кандидаты `data-map` дают `evidence` таблицам/текстам.
- `scenarios[]` — сценарии ввода для трасс: `{ id, frames, region? ("ntsc"|"pal"),
  maxSteps?, maxMemoryRecords? (500000), events?: [{frame, buttons[]}] }` (до 16 сценариев,
  кадры строго по возрастанию, `frame < frames`). Каждый сценарий прогоняется встроенным
  `runM68kEmulator` с `memoryTrace.addressRanges`, покрывающими файловый каталог/файлы/
  диапазоны текстов миссий (или весь ROM, если диапазоны не заданы); трасса агрегируется
  по адресам, усечение/ранний `stopReason` — warning и понижение полноты evidence.
  Общие бюджеты схемы: сумма шагов сценариев ≤ 200 000 000, сумма `maxMemoryRecords`
  ≤ 4 000 000; у `dataMap.fuzz` — `iterations * maxStepsPerRun` ≤ 100 000 000 и
  `iterations * maxMemoryRecords` ≤ 2 000 000.
- `files?` — каталог файлов ROM: `{ directoryAddress, endAddress?, maxEntries? (256),
  fileEnds?: Record<имя, hex-адрес> }`. Каталог — массив 8-байтных записей
  (`u32be` имя-указатель, `u32be` данные-указатель), терминатор — нулевой указатель имени.
  Размер файла — до следующего указателя данных, последний — до `endAddress`/конца ROM;
  `fileEnds` переопределяет конец отдельного файла (например, если каталог/строки лежат
  внутри диапазона предыдущего файла). Дубли/выходы за ROM/непересекающиеся диапазоны —
  ошибка; имя файла только ASCII.
- `tables[]` — INI-подобные ASCII-файлы из каталога: `{ id, file, section, mode?
  ("columns"|"key-value"), role? ("construct"|"combat"|"ranking"|"houses"|"aux"),
  columns?: Record<поле, индекс-столбца> }`. Секции `[NAME]`, строки `Ключ=значение`
  (CRLF/LF); строки вне печатного ASCII (`0x20..0x7E`) пропускаются, ключ ≤128
  символов, значение ≤256; `columns` режет значение по запятым в числа (невалидная
  строка — warning и пропуск), `key-value` сохраняет строку как есть. `construct` даёт сущности
  (`cost`, `buildTimeTicks`, `hp` + любые доп. колонки в `stats`), `combat` добавляет
  к совпадающей строке `range` → `attackRange`/`stats.range`, `damage`/`reloadTicks` в
  `stats`, `speed` → `speed` (с `speedScale`); остальные роли идут в отчёт.
- `entities?` — `{ defaultFaction?, defaultKind?, costResource?, buildTimeMsPerTick? (1000),
  speedScale?, overrides?: Record<строка, { id?, name?, kind?, sprite?, animation?,
  faction?, movement?, width?, height?, footprint?, costResource?, buildTimeMsPerTick?,
  tags?, requires?, produces?, storage?, incomePerSecond? }>, ignoreRows? }`. Строка без
  валидного `hp >= 1` пропускается с warning; `id` — slug строки или `override.id`;
  `cost` — `{ [costResource]: cost }`, `buildTimeMs = buildTimeTicks * buildTimeMsPerTick`
  (clamp 0..10 000 000); `storage`/`incomePerSecond` override переносятся в тип здания
  (ключи ресурсов должны быть объявлены в `resources`, лимит 64 ключа).
- `resources`, `economy`, `maps` — `resources` (`initial/max/color`), `economy.buildQueueMax`,
  `maps.<id>` (`width/height/cellWidth/cellHeight/terrain/zones`, `cells` или
  `defaultTerrain` для заполнения сетки). `resources` дополняется автоматически
  ресурсом стоимости (`costResource`/override) и `credits` для квоты с warning, если они
  не объявлены; иной `quotaResource` должен быть объявлен в конфиге (иначе ошибка схемы).
- `missions?` — `{ houses[]: { id, label, filePrefix, textRange {start,end}, roles?
  (["briefing","victory","defeat","hint"]) }, mapId, missionDurationMs? (600000),
  quotaKeyword? ("credits"), quotaResource? ("credits"), minTextLength? (4),
  scenarioFormat? }`.
  Файлы миссий — `<filePrefix><NNN>.INI` из каталога; тексты — непрерывные печатные
  ASCII-серии (`0x20..0x7E`), разделённые NUL/непечатаемыми байтами, в `textRange` ROM
  по `roles.length` на миссию. Квота ищется без regex: число перед
  `quotaKeyword` в briefing/hint → цель `resourceAtLeast`; иначе цель `entityDefeated`
  (враг). Победа — `objectiveComplete`, поражение — гибель игрока или `timeElapsed`.
  Без `missions` создаётся одна fallback-миссия `mission1` (confidence `low`).
- `missions.scenarioFormat?` (20.3) — декодер бинарных сценариев
  `genesis-scenario-v1` (`services/extractor/src/core/scenario-genesis.ts`):
  `{ kind: "genesis-scenario-v1", unitTypes[], structureTypes[] (индекс → id сущности
  или null), victoryIgnoredBuildings? (id зданий, не считаемых для условия «нет
  построек»; по умолчанию []), houseFactions[] (индекс дома сценария →
  player/enemy/neutral), spawnTimeMsPerUnit? (1000), repeatMaxWaves? (64) }`.
  Формат: big-endian записи basic-заголовка (3 строки-картинки + 6 чисел), секция 1
  (`S` — номер сценария, `B` — bloom-позиции), дома 2..5 (`Q` квота, `C` стартовые
  кредиты, `B` мозг `H`/`C`, `M` лимит юнитов), CHOAM (6), команды (7), юниты (8:
  индекс, дом, тип, hp, packed-позиция `(y<<6)|x`, ориентация, действие), структуры
  `ID` (9 `0x49`: id, дом, тип, hp, позиция) и `GEN` (9 `0x47`: позиция, дом, тип),
  подкрепления (10: дом, тип, локация 6=ENEMYBASE/7=HOMEBASE, время, флаг `+`=repeat),
  терминатор `0xffff`.
  Из сценария в миссию попадают: `placements[]` с `faction` (игрок — дом с `B=H`;
  остальные по `houseFactions`), `resources` (стартовые кредиты игрока), `spawns[]`
  (`trigger: time` из времени × `spawnTimeMsPerUnit`, `repeat.everyMs` и
  `maxWaves = repeatMaxWaves`, спавн у базы дома/противника или центра зоны
  `start`/`spawn`), реальные `objectives`/`victory`/`defeat` из `Q` и флагов
  `LoseFlags` (ключ 7: 1 — враг без построек, 2 — у игрока есть постройки,
  4 — квота, 8 — таймаут) и `WinFlags` (ключ 8: 1 — враг без построек, 2 — игрок без
  построек, 4 — квота, 8 — таймаут; знание `0x10` не моделируется): условие победы
  выражается `allOf`/`anyOf`/`not`/`entityAlive` по считаемым типам зданий,
  поражение — `finish AND NOT objectiveComplete`. Ошибка разбора — warning и
  text-fallback без размещений.
- `scenes?` — кооперация фаз `game-model` с id сцен пака; `startMission?` — стартовая миссия
  (проверяется по извлечённым миссиям); `scriptPatterns?` (`["*.EMC","SCEN*.INI"]`) —
  glob с ровно одной `*` для отбора файлов в `scripts[]` (`emc`/`scenario`/`ini`/`other`,
  сценарии привязываются к `missionId`).

## Отчёт `game-model-extraction` v1

`{ schemaVersion: 1, format: "game-model-extraction", game, rom { size, sha256 },
dataMap { enabled, tables, texts, rules, runtimeReads, readSites }, scenarios[] {
id, frames, region, stopReason, steps, traceReads, uniqueAddresses, truncated },
tables[] { id, file, section, address, byteLength, rows[{key,lineAddress,values}],
evidence, confidence }, entities[] { id, kind, name, rowKey, tableId, combatTableId?,
stats, cost, evidence, confidence }, texts[] { id, missionId?, role?, address,
byteLength, text, dataMapId?, runtimeReads, evidence, confidence }, missions[] { id,
name, house, index, mapId, scenarioFile, scenarioAddress, scenarioBytes, scenarioSha256,
objectiveId, objectiveConditionKind ("resourceAtLeast"|"entityDefeated"|"structuresDestroyed"|"resourceOrStructures"),
quotaAmount?, startingCredits?, placements?, spawns?, loseFlags?, winFlags?, textIds,
scriptIds, evidence, confidence }, scripts[] { id, file, kind, address, byteLength, sha256, missionId?,
evidence, confidence }, summary { tables, entities, texts, missions, scripts,
high/medium/lowConfidence }, warnings[] }`. Схема проверяет уникальность id, ссылки
`textIds`/`scriptIds`/`missionId` и согласованность `summary` с массивами.

### Evidence и confidence

- `evidence.kind`: `rom-bytes` (разбор байтов/строки), `file-directory` (запись каталога),
  `data-map` (кандидат таблицы/текста из отчёта `data-map`), `trace` (чтения ROM-адреса
  сценарием ввода: сценарии, число чтений, адреса, первый site), `text-scan` (скан
  печатных ASCII-серий в диапазоне), `config` (метаданные/override из конфига).
- `confidence`: `high` — трасса + (`data-map` или структурное evidence `rom-bytes`/
  `file-directory`/`text-scan`), либо `data-map` с `confidence=high` + структурное;
  `medium` — любое не-config evidence; `low` — только config/fallback.

## Интеграция

- `extract-all` вызывает `extractGameModel` при наличии `remake.gameModel`, пишет
  `extracted/<game>/game-model/{game_model.json,extraction.json}`; дальше
  `exportRemakePack` переносит `game_model.json` в `assets/game-model/game_model.json`
  (17.1), Runtime/Studio/generic-адаптер используют его без изменений.
- Контрактный реестр: `game-model` и `game-model-extraction` зарегистрированы в
  `CONTRACT_DESCRIPTORS` (`packages/contracts/src/contract-versions.ts`).
- Dune (`workspace/games-configs/dune.json`): каталог `0x52C34` (37 файлов, конец
  `0x60E8C`, `UNIT.EMC` заканчивается на `0x52C34` через `fileEnds`); `HOUSE.INI`
  (`Harkonnen`/`Atreides`/`Ordos`), `PROFILE.INI` (`CONSTRUCT` 46 строк, `COMBAT` 27,
  `RANKING` 9); сценарий `boot` 120 кадров; миссии `SCENA`/`SCENO`/`SCENH` 001..009
  (27 миссий) с текстами briefing/victory/defeat/hint из диапазонов `0x1B51D..0x1F344`;
  скрипты `*.EMC` + `*.INI` (37 файлов, включая `BUILD/PLAYER/TEAM/UNIT.EMC`). Извлекается
  27 юнитов, 19 зданий, 108 текстов, 27 миссий, 37 скриптов; все элементы получают
  `high` (трасса + data-map/структура).
- **20.3: реальные данные кампании Dune.** `missions.scenarioFormat` декодирует все
  27 `SCEN*.INI` (`genesis-scenario-v1`): размещения юнитов (секция 8), структур `ID`
  и `GEN` (секция 9; `GEN`-плиты типов 0/1 не размещаются как сущности, стены типа 14
  размещаются, но не считаются для условия «нет построек»), подкрепления (секция 10)
  в `spawns[]`, стартовые кредиты дома-игрока в `resources` миссии, квоту и реальные
  `LoseFlags`/`WinFlags` в `victory`/`defeat`/`objectives`. Типы сценария маппятся на
  id юнитов/зданий массивами `unitTypes`/`structureTypes`, дома — `houseFactions`
  (дом 3 — Sandworm — `neutral`). Декодер отдаёт 19..203 размещения и 0..15 спавнов
  на миссию, стартовые кредиты 990..2500, квоты 1000/2700 для миссий 1–2 и
  `structuresDestroyed` для 3–9; `warnings: []`. Карта `arrakis` — 64×64.
  Для кампанийного прогона в конфиге явно заданы модельные параметры (не из ROM,
  evidence `config`): `entities.overrides.Refinery.incomePerSecond.credits = 300`
  (пассивный аналог добычи спайса харвестерами), `buildTimeMsPerTick = 50`
  (масштаб тиков постройки) и `repeatMaxWaves = 1` (однократные подкрепления:
  волна `+` в Genesis-данных ограничена одной). Детерминированный локальный прогон
  всех 27 миссий трёх домов до финала — `tests/dune-campaign.test.ts`
  (skipIf без ROM; автоигрок `tests/helpers/dune-campaign-runner.ts`).

## Ограничения

- Извлекаются таблицы/метаданные, тексты и (с 20.3 при `scenarioFormat`) размещения,
  спавны, стартовые кредиты и условия победы/поражения из бинарных сценариев; команды
  `.EMC` и байткод сценарных скриптов по-прежнему не транслируются (сценарий
  учитывается как скрипт с адресом/размером/sha256). Флаги CHOAM/команды (секции 6/7)
  декодируются парсером, но в модель не переносятся; бит `0x10` флагов и таймаут
  (`0x8`) не моделируются (warning при встрече). Дом-игрок определяется по `B=H`,
  остальные — по `houseFactions`; плиты `GEN` типов 0/1 (SLAB) не создают сущностей,
  чтобы уложиться в лимит 256 сущностей `open-logic` (реальные миссии содержат до
  219 `GEN`-записей).
- Построение характеристик опирается на соглашение об именах колонок `construct`/
  `combat`; нестандартные таблицы требуют конфига `columns`/`overrides`.
- `buildTimeMs` — масштабирование `buildTimeTicks` конфигом (`buildTimeMsPerTick`), не
  измеренное время движка; `quota` — эвристика «число перед ключевым словом».
- Без сценариев трасс или при усечении трассы confidence понижается/появляются warnings;
  отчёт остаётся валидным и детерминированным.
