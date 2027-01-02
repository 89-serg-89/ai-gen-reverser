# Security-аудит шага 20.3: реальные данные кампании Dune и прогон 27 миссий (закрытие TD-148)

- **Дата:** 2027-01-02 13:41:16
- **Диапазон:** рабочее дерево относительно `HEAD 8be316c` + новые untracked-файлы
  (`docs/process/universalization-20.3-20270102.md`,
  `services/extractor/src/core/scenario-genesis.ts`, `tests/dune-campaign.test.ts`,
  `tests/helpers/dune-campaign-runner.ts`).
- **Ключевые файлы:** `services/extractor/src/core/scenario-genesis.ts`,
  `services/extractor/src/core/game-model-extract.ts`,
  `packages/contracts/src/game-model.ts`,
  `packages/contracts/src/game-model-extraction.ts`,
  `packages/runtime/src/remake/open-logic.ts`,
  `packages/runtime/src/remake/campaign.ts`,
  `workspace/games-configs/dune.json`, `tests/game-model-extraction.test.ts`,
  `tests/open-logic.test.ts`, `tests/dune-campaign.test.ts`,
  `tests/helpers/dune-campaign-runner.ts`.

## Вердикт

**Блокирующих уязвимостей (P0/P1) нет.** Новый бинарный парсер `genesis-scenario-v1`
работает только с байтами ROM (недоверенный вход), но строго ограничен по длине
чтений, числу записей/списков и не имеет неограниченных циклов, рекурсии, `eval` или
интерполяции в команды/пути; ошибки разбора локализованы (`try/catch` → warning →
text-fallback), а итоговая модель и отчёт проходят zod-валидацию (`parseGameModel`,
`parseGameModelExtractionReport`) перед записью. Новые поля контрактов
(`mission.resources`, `faction` в placements/spawns, `scenarioFormat`,
`storage`/`incomePerSecond` в overrides) валидируются схемами с лимитами ключей/чисел
и перекрёстной проверкой объявленных ресурсов; рантайм-изменения (`OpenLogicSession`,
`buildMissionEntities`, `spawnWave`, делегаты `OpenLogicCampaign`) используют только
провалидированные значения и не добавляют новых каналов ФС/сети/исполнения кода.
Утечек путей/секретов/ROM-байтов в диффе и отчёте нет; новых зависимостей нет.
Найдены только P2 (hardening/тесты/доки).

## Область и гейты

- Полный набор гейтов не перезапускался (согласно процессу): опираюсь на таблицу
  `reviewer` шага в задаче — `npm test` 1373 passed / 20 skipped,
  `npm run typecheck`, `npm run build`, `npm run check:boundaries` 14/14,
  `npm run docs:check` — зелёные. Изменений `package.json`/lock-файлов нет, поэтому
  `npm audit --omit=dev` не требовался.
- Точечно проверены по коду и потоку данных: парсер `parseGenesisScenario` (все
  `read*`/лимиты/терминатор/циклы), декодер `decodeGenesisScenarioMission`, контракты
  `game-model`/`game-model-extraction` (новые поля, `superRefine`), рантайм
  `OpenLogicSession`/`OpenLogicCampaign`, тестовая обвязка и её `skipIf`/пути,
  дифф доков/процесс-отчёта на утечки.

## Находки P0/P1

Нет.

## Находки P2

1. **`services/extractor/src/core/game-model-extract.ts:1058-1070` (CWE-20/несоответствие
   лимитам схемы, hardening).** `noStructuresCondition` строит `allOf` из
   `countedBuildingTypes.length` условий без ограничения, тогда как
   `gameModelConditionSchema` допускает `allOf`/`anyOf` максимум с 16 условиями
   (`packages/contracts/src/game-model.ts:366,372`). Схема extraction разрешает до 768
   сущностей (`extractedEntitySchema`, `buildings` до 512+), поэтому конфиг с >16
   не-игнорируемыми типами зданий даёт невалидное условие, и `parseGameModel(modelInput)`
   в конце `extractGameModel` выбрасывает исключение — извлечение падает на валидном
   конфиге (fail-closed, не эксплуатируется из ROM, но хрупко). Для Dune сейчас 14
   учитываемых зданий (19 − 5 игнорируемых), поэтому проходит. **Фикс:** резать
   условия на группы ≤16 и соединять вложенным `allOf` (или проверять число
   не-игнорируемых типов в `parseGameModelExtractionConfig`); негативный тест на >16.
2. **`services/extractor/src/core/game-model-extract.ts:1097-1099,1139-1230,1905,1951`
   (CWE-400, hardening).** Декодер сценария пишет по одному warning'у на каждую
   неизвестную/пропущенную запись (до `MAX_RECORDS = 8192` на сценарий, плюс
   `parsed.warnings`), а обрезка до 256 и 1024 символов делается только при сборке
   отчёта. Намеренно повреждённый сценарий в ROM порождает тысячи строк в массиве
   `warnings` (объём ограничен ROM и `MAX_RECORDS`, т.е. не OOM, но память/лог
   раздуваются, а повторяющиеся «placement limit reached» вытесняют значимые
   предупреждения из первых 256). **Фикс:** ограничивать число предупреждений на
   сценарий (счётчик + одно итоговое «N более») и/или не пушить одинаковое сообщение
   на каждую запись после достижения лимита.
3. **`tests/helpers/dune-campaign-runner.ts:206-243` (тесты/устойчивость обвязки).**
   Цикл по миссиям — `while (true)` без общего предохранителя на число миссий/кадров
   (ограничен только `maxFramesPerMission` на одну миссию). Если регрессия кампании
   начнёт циклически переводить `level → briefing → level` с тем же валидным
   префиксом `${houseId}_mission`, тест зависнет вместо быстрого падения. **Фикс:**
   предел миссий (например, ≤16 на дом/общий счётчик кадров) с понятной ошибкой.
4. **`docs/history.md:714` (доки, P2).** В записи шага упомянут несуществующий ключ
   конфига `victoryIgnoredStructureTypes` (в схеме и `dune.json` —
   `victoryIgnoredBuildings`) и оставлен плейсхолдер «**Процесс/P2:** ожидается.»
   до подведения итогов ревью/security. **Фикс:** убрать несуществующий ключ и
   заполнить строку процесса после отчётов.

## Проверенный чек-лист

- **Пути и ФС:** изменения не трогают path-guard, загрузчики/распаковку/раздачу;
  новый парсер работает in-memory над `rom.subarray(...)`, строки в путь не попадают.
  Тест пишет только в `makeTmpWorkspace()` (`os.tmpdir()/agr-test-*`). —
  нарушений нет.
- **Инъекции команд:** новых `child_process`/`exec`/`execFile` нет; `scenario-genesis.ts`
  без Node-API кроме `Buffer` (Node-сервис extractor, границы пройдены). — не применимо/чисто.
- **Веб/Studio/XSS/CSP:** серверные страницы/клиент не менялись; новые поля
  контрактов — числа/идентификаторы по regex, строк в HTML не добавляют. — чисто.
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm` не добавлялись;
  парсер — чистый императивный разбор без динамического кода; `faction`-override —
  закрытый union `player|enemy|neutral` из zod-схемы, не из строки ROM. — чисто.
- **Валидация и DoS (парсер ROM):** `readU8/readU16/readBytes` проверяют границы
  (включая `offset + length > length` и `length < 0`); строки ≤ `MAX_STRING_BYTES=256`;
  bloom ≤ `MAX_LIST_COUNT=4096`; записей ≤ `MAX_RECORDS=8192` (каждая итерация читает
  ≥1 байт → цикл гарантированно конечен); обязательный терминатор `0xffff` без
  хвостовых байтов; неизвестные маркеры/субтипы/поля — исключение, ловится в
  `extractMissions` и превращается в warning + text-fallback; `houses` ≤4 по
  конструкции (маркеры 2..5), поиск по ним O(1)-мал; `uniqueIdentifier` ограничен
  (≤1000 placements, суффикс <10_000). Размер сценария ограничен отчётом/ROM
  (`scenarioBytes ≤ 16 МБ`). Zod-схемы: `boundedRecord`/`boundedNumberRecord` с
  `max` ключей (64/128), числа `finite` и с верхними границами; ключи — `identifierSchema`
  (`^[A-Za-z0-9][A-Za-z0-9._-]*$`), `__proto__`/`constructor`/`prototype`-поллюшен
  через `mission.resources`/`overrides.storage`/`incomePerSecond` невозможен
  (ведущий `_` запрещён), чтение только через `Object.hasOwn`; циклических/глубоких
  структур в новых полях нет. — замечания P2-1/P2-2 выше.
- **LLM-границы:** LLM в шаге не участвует, ключи/секреты не логируются. — не применимо.
- **Сеть/Docker/зависимости:** новых зависимостей, портов, Docker-изменений нет;
  оракул не затронут. — чисто.
- **Утечки и юридический периметр:** `git diff` и untracked-файлы проверены на
  абсолютные пути, токены/секреты, ROM-байты/`workspace/extracted`/golden: в
  диффе только относительные пути (`workspace/roms/...` — существовавший ранее
  `DUNE_PATH` в `tests/helpers/fixture-rom.ts`), синтетические фикстуры и реальные
  данные только как метаданные/ожидания теста (`skipIf` без ROM). — чисто.

## Пробелы тестов безопасности

- Нет негативного теста парсера на `MAX_RECORDS` (>8192 записей) — проверены только
  `MAX_STRING_BYTES`, `MAX_LIST_COUNT`, обрезка, хвост, неизвестные маркеры/субтип/
  поле дома.
- Нет теста на >16 не-игнорируемых типов зданий (см. P2-1) и на обрезку/дедупликацию
  warning'ов сценария (см. P2-2).
- Нет негативного теста схемы `game-model` на `mission.resources` с необъявленным
  ресурсом и на лимит 128 ключей/верхние границы значений (проверка в
  `packages/contracts/src/game-model.ts:911-921` добавлена, тест отсутствует), а также
  на некорректный `placement.faction`/`spawn.faction` (enum покрыт zod, негативный
  кейс не зафиксирован).
- Нет теста конфига `scenarioFormat` на границы (`unitTypes`/`structureTypes` 256,
  `spawnTimeMsPerUnit`/`repeatMaxWaves`, `houseFactions` 1..8) и на `scenarioBytes`
  сверх лимита отчёта.
