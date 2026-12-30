# Security-аудит шага 17.4 — движение/приказы, бой, экономика/постройка, ИИ противника

## Вердикт

Блокирующих уязвимостей (P0/P1) не обнаружено. Дифф шага не добавляет ФС/путей,
shell/`execFile`, HTTP/HTML/DOM, `eval`/`vm`/LLM-поверхностей: `contracts/open-logic.ts`
остаётся браузерно-безопасным (только `zod`), `runtime/remake/open-logic-sim.ts` и
`runtime/remake/open-logic.ts` импортируют только `contracts`/`input`, dev-only
`oracle/open-logic-verify.ts` не изменялся и по-прежнему принимает ROM/модель/сценарий
объектами без путей. Ключи `__proto__` отклоняются `identifierSchema` (первый символ —
буква/цифра), zod 3.25.76 не поллютит прототип на `z.record`/`.strict()`; секретов,
ROM/ассет-байтов, `workspace/extracted/` и абсолютных путей в диффе нет. Найдены только
P2 (robustness/hardening/DoS на валидном dev-входе, к продукту открытая логика пока не
подключена): несоответствие `width/height` зданий схеме состояния (подтверждено
репро-вызовом: валидная модель с `footprint*cellWidth > 1024` бросает
`OpenLogicValidationError` на `session.state`/`snapshot`), наследуемые свойства объекта
при id ресурса `constructor`/`toString` в доходах/хранении (подтверждено репро:
возвращается строка вместо числа), отсутствие агрегатного бюджета работы симуляции
(повторный поиск клетки производства/спавна на каждом кадре, `findOpenPlacementCell`
O(клетки×площадь), Dijkstra/кэш путей на сущность) в пределах лимитов контракта, и
отсутствие валидации `options.initialState`/`viewport` в конструкторе `OpenLogicSession`
при прямом вызове API.

## Область проверки

- Шаг 17.4 ROADMAP, диапазон `47de4e6..рабочее дерево` (изменения не закоммичены;
  `47de4e6` — `step 17.3`).
- Ключевые файлы (прочитаны целиком): `packages/contracts/src/open-logic.ts`,
  `packages/runtime/src/remake/open-logic.ts`,
  `packages/runtime/src/remake/open-logic-sim.ts`,
  `services/extractor/src/oracle/open-logic-verify.ts`, `tests/open-logic.test.ts`,
  `tests/open-logic-sim.test.ts`, `workspace/games-configs/dune.json`.
- Окружение: `packages/contracts/src/game-model.ts` (схема/лимиты модели,
  `evaluateGameModel*`), `packages/contracts/src/{types,contract-versions}.ts`,
  `packages/runtime/src/remake/input.ts`, документация шага
  (`knowledge/open-logic.md`, `knowledge/game-model.md`, `docs/architecture.md`,
  `docs/tech-debt.md`, `ROADMAP.md`).
- Гейты: взяты из таблицы `reviewer` (передана в промпте) — `npm test`
  1313 passed/19 skipped (репро-прогон `tests/open-logic*.test.ts` после P2-правок:
  34 passed/2 skipped), `npm run typecheck`/`npm run build` — зелёные,
  `npm run check:boundaries` — 14/14 (перепроверено точечно: 14 passed),
  локальная Dune-сверка `RUN_DUNE_OPEN_LOGIC=1` (`dune-gameplay`) — passed.
  Полный набор не перезапускался. Точечно: репро на собранном `dist` для P2-1
  (валидная модель `footprint 8×8`, `cellWidth 256` → `session.state` бросает
  `OpenLogicValidationError: entities.0.width: Number must be less than or equal to 1024`),
  репро для P2-2 (ресурс `constructor` → `computeOpenPassiveIncome`/
  `computeOpenStorageBonus` возвращают строку `'function Object() { [native code] }…'`),
  проверка поведения `z.record`/`.strict()` с ключами `__proto__`/`constructor`
  (zod 3.25.76: `__proto__` отклоняется `identifierSchema`, `constructor` пишется
  собственным свойством). Зависимости/лок-файлы не менялись — `npm audit` не требовался.

## Находки

### P0/P1

Нет.

### P2-1 — несоответствие размеров сущностей зданий схеме состояния (robustness/валидация)
`packages/contracts/src/open-logic.ts:189-190` (`openLogicEntityStateSchema.width/height`
— `max(1024)`), `:345` (`entities` состояния), `packages/runtime/src/remake/open-logic.ts:569-570`
(`buildMissionEntities`: `building.footprint.width * cellWidth`), `:892-893`
(`buildInitialEntities`), `:1184-1185` (`createEntityForType`), `:1303-1304`
(`spawnWave`: `footprint * cellWidth/cellHeight`), `:908-910` (`get state`),
`:1857-1879` (`structuredCloneState` → `validateOpenLogicState`), `:2072`
(`runOpenLogicScenario` → `session.snapshot()` на checkpoint).
Вектор: валидная по `game-model` модель (`footprint` до 32×32, `cellWidth/cellHeight`
до 1024 → пиксельный размер здания до 32768) с любой миссией/сценарием, где есть здание
(или `initialState.entities` со зданием), при обращении к `session.state`/`snapshot()`/
`runOpenLogicScenario` бросает `OpenLogicValidationError` на `entities.N.width/height` —
вместо отчёта `passed: false` или `passed: true`; в `verifyOpenLogicScenario`
исключение прерывает сверку до запуска эмулятора/оракула. Не обход границ и не утечка
(модель/сценарий — dev/workspace-вход), но собственная генерация создаёт документ,
не проходящий собственную схему, а один и тот же валидный вход падает по-разному в
зависимости от `cellWidth`. Фикс: согласовать лимит `width/height` в
`openLogicEntityStateSchema` с `32 * 1024` (или ограничить пиксельный размер здания в
`game-model`/клампить в `toStateEntity` с предупреждением) и добавить тест на крупное
здание/`cellWidth`.

### P2-2 — чтение наследуемых свойств объекта при id ресурса `constructor`/`toString` (CWE-1321-класс, hardening)
`packages/runtime/src/remake/open-logic-sim.ts:472` (`computeOpenPassiveIncome`:
`totals[resource] = (totals[resource] ?? 0) + rate`), `:491`
(`computeOpenStorageBonus`: `totals[resource] = (totals[resource] ?? 0) + amount`),
`:542` (`canOpenStartProduction`: `(resources[resource] ?? 0) < amount` без `Object.hasOwn`);
`packages/contracts/src/game-model.ts:14-18,595` — `identifierSchema`/`boundedRecord`
разрешают id ресурса `constructor`, `toString`, `valueOf`, `hasOwnProperty`.
Вектор: валидная модель с ресурсом с id `constructor` (объявлен в `resources`, на него
ссылаются `incomePerSecond`/`storage`/`cost` здания). `Object.hasOwn(model.resources,
"constructor")` истинно, поэтому проверка проходит, но `totals` — обычный `{}`:
`totals["constructor"]` читает унаследованный `Object`, и `(Object ?? 0) + rate` даёт
строку `'function Object() { [native code] }2'`. Экспортированные функции нарушают
свой тип `Record<string, number>`; в `accrueOpenIncome` такая строка отсекается
`Number.isFinite` (доход для этого ресурса молча равен 0), а при будущих потребителях
арифметика/`JSON`-сериализация дадут некорректный результат (потенциально `NaN` в
`Math.max(0, storage)`). В `canOpenStartProduction` без `Object.hasOwn` пропуск ключа в
`resources` (прямой вызов API) читает унаследованное значение прототипа. Глобального
прототип-поллюшена нет (`__proto__` запрещён схемой), но это корректность/защита от
спец-ключей. Фикс: читать через `Object.hasOwn` (или создавать `Object.create(null)` и
не наследовать прототип) в обеих агрегациях и в проверке стоимости; тест на ресурс
`constructor`/`toString`.

### P2-3 — алгоритмическая нагрузка симуляции без агрегатного бюджета (DoS-hardening, dev-сценарии)
`packages/runtime/src/remake/open-logic-sim.ts:556-617` (`findOpenPlacementCell`:
аллокация `Uint8Array(width*height)` на каждый вызов, полный перебор
`(W-w+1)*(H-h+1)` кандидатов с проверкой всего прямоугольника `w*h` без раннего выхода
по лучшему/пропуска — на пустой проходимой карте валидная крупная сущность, например
`unit.width=512, cellWidth=4` → `w=h=128` и карта 256×256, даёт ~272 млн проверок клеток
за один вызов), `packages/runtime/src/remake/open-logic.ts:1195-1262` (`stepProduction`:
завершённая очередь при отсутствии места сохраняется и повторяет полный
`findOpenPlacementCell` каждый кадр до `buildQueueMax` = 64 записей × 60 000 кадров),
`:1287-1340,1367-1405` (`spawnWave`/`stepSpawns`: `count` до 1024 на запись и
`repeat.maxWaves` до 1000; при недоступном размещении каждая волна заново сканирует
сетку), `open-logic-sim.ts:123-243` (`planOpenPath`: до 8192 расширений с бинарной
кучей) и `packages/runtime/src/remake/open-logic.ts:1411-1454,1464-1557`
(`pathCache`/`stepMovement`: путь пересчитывается при смене целевой клетки для каждой
из ≤256 сущностей, кэш хранит до 256 путей по ≤8192 клеток — заметный объём памяти).
Всё в пределах объявленных лимитов контракта (`frames ≤ 60 000`, сущности ≤256,
`spawn count ≤1024×repeat`, Dijkstra 8192) и валидной `game-model`. Продуктовой
поверхности у `OpenLogicSession` пока нет (`knowledge/open-logic.md`: не подключён к
`main.ts`/`GameRuntime`/Studio), вход — dev-сценарий/модель, поэтому P2: при будущем
подключении или запуске сверки на большом сценарии это таймаут/зависание вместо
отчёта; `TD-141` покрывает только бюджет эмулятора/оракула, не симуляции. Фикс:
ранний выход/прогресс `findOpenPlacementCell` (переиспользовать сетку занятости между
вызовами, ограничить кандидатов радиусом), бюджет попыток размещения на кадр/сценарий
(например, не чаще N кадров), лимит суммарных расширений путей за кадр и/или
`OPEN_LOGIC_MAX_PATH_CACHE_CELLS`; тест-стресс на большой карте/повторе.

### P2-4 — конструктор `OpenLogicSession` не валидирует `options` при прямом вызове API (hardening)
`packages/runtime/src/remake/open-logic.ts:756-838` (конструктор читает
`options.viewport?.width/height` без схемы и `options.initialState` без
`openLogicInitialStateSchema`; `initial.missionTimeMs`/`resources`/`entities`/`order`
принимаются как есть), `packages/contracts/src/open-logic.ts:400-412`
(`openLogicInitialStateSchema` применяется только в `runOpenLogicScenario`).
Вектор: прямой потребитель API (тесты/будущие 17.5–17.6) передаёт `viewport` с
`NaN`/`Infinity`/отрицательными значениями или `initialState` с `NaN`/`Infinity` в
`resources`/`missionTimeMs`/координатах — до валидации сценария это даёт `NaN` в
`camera`/`resources`/`levelFrame` и затем неожиданный `OpenLogicValidationError` из
`session.state`/`snapshot()` либо некорректные вычисления; ограничение числа сущностей
в `buildInitialEntities`/очереди есть, но остальные поля не проверяются. Не достижимо
через валидированный сценарий (`validateOpenLogicScenario`), поэтому P2. Фикс:
валидировать `viewport` (`8..1024`) и `initialState` схемой в конструкторе (или
принимать только `OpenLogicScenarioConfig`-провалидированный объект) и бросать явную
ошибку; тест на невалидные `options`.

## Проверенный чек-лист

- **Пути и ФС:** не применимо — в диффе нет `fs`/`path`/`child_process`. Dev-only
  `services/extractor/src/oracle/open-logic-verify.ts` не изменялся, принимает
  `rom: Uint8Array`, `model` (валидируется `parseGameModel`, см. закрытый P2-2
  прошлого отчёта), `scenario` (валидируется `validateOpenLogicScenario`), путей не
  читает; `decodePngRgba` ограничивает размеры 8..1024 (закрытый P2-4 17.3). Сценарий
  `dune-gameplay` читается тестами по фиксированным относительным путям
  `workspace/...` (`RUN_DUNE_OPEN_LOGIC=1`), новых путей/записей нет. Выход за
  `workspace/`/symlink-гонок нет (ФС-операций нет).
- **Инъекции команд:** не применимо — `exec`/`execFile`/`spawn`/shell-строк в диффе
  нет; `r2` не затрагивается.
- **Веб/Studio/XSS/CSP:** не применимо — HTTP-маршрутов/HTML/DOM/клиентского кода нет;
  `open-logic` возвращает структурированные данные/отчёт. Текстовые поля HUD
  проходят `truncate` (очистка управляющих символов `\u0000-\u001f\u007f`, лимиты
  120/160/256/512); строки `mismatches` усечены до 512 (`compareValue` уже исправлен).
  При будущем HTML-рендере HUD/отчёта потребуется экранирование (отметить в 17.5/17.6).
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm`/динамических импортов
  в диффе нет; `initialState.entities[].order`/JSON-сценарии — декларативные данные,
  не код; `order` валидируется `validateOpenLogicOrder` в `issueOrder`
  (`open-logic.ts:1046-1050`), `orderSelected` отклоняет нестроковый/необъектный
  target. Границы: `contracts/open-logic.ts` — только `zod`;
  `runtime/remake/open-logic-sim.ts` — `contracts` (типы/константы);
  `runtime/remake/open-logic.ts` — `contracts`, `./input.js`, `./open-logic-sim.js`
  (нет Node/M68k/DOM). `npm run check:boundaries` — 14/14.
- **Валидация и DoS:** схемы `.strict()`, лимиты `frames ≤ 60 000`, `events ≤ 512`,
  `checkpoints 1..64`, `scenarios ≤ 16`, `entities ≤ 256`, `production ≤ 256`,
  `spawns ≤ 64`, `spawns.waves ≤ 1000`, `nextMs ≤ 1e10`, `cooldownMs ≤ 1e7`,
  идентификаторы `^[A-Za-z0-9][A-Za-z0-9._-]*$` (запрещает `__proto__` и любые
  спец-ключи с `_`/`-` в начале; `constructor`/`toString` допустимы — см. P2-2),
  координаты `finite`/`max 1e6`, `hp/maxHp` ≤ 1e9, `order` — взаимные ограничения
  полей (`superRefine`), `spawns`-записи валидируются по ключам, `minMatchRatio` 0..1;
  `runOpenLogicScenario` валидирует сценарий и отчёт, `structuredCloneState` —
  состояние (но см. P2-1: схема состояния уже́ модели). ReDoS: регулярки линейные
  (`identifierSchema`, `truncate` `[\u0000-\u001f\u007f]+`, разбор id миссии
  `/^(.+?)_mission(\d+)$/` — ленивый, без вложенных квантификаторов). Прототип-поллюшена
  нет: `z.record`/`.strict()` отклоняют `__proto__` (проверено на zod 3.25.76),
  `Object.hasOwn` используется в `listOpenMissionGroups`, `buildMissionEntities`,
  `currentMission`, `activeMap`, `refreshMission/refreshDerived`, `evaluateOpenStateExpectation`,
  `getOpenUnitDefinition/getOpenBuildingDefinition`, `terrainAt`, `accrueOpenIncome`;
  исключение — агрегации доходов/хранения/стоимости (P2-2). Переполнения/`NaN`/
  `Infinity`: входные числа ограничены `finite`/`int`, `roundOpenCoordinate`,
  клампы координат/кулдаунов/ресурсов (`accrueOpenIncome` держит остаток < 600000,
  итог ≤ 1e9), `reloadMs` ≤ 1e7; `dtMs` фиксированный. Enum/switch: `phase`,
  `order.kind`, `buttonsMask` (с `default: break`), `faction`, `kind` — покрыты;
  неизвестные значения отклоняются схемой. Алгоритмические DoS-границы — P2-3;
  размера JSON-документа сценария (аналог `GAME_MODEL_MAX_JSON_BYTES`) нет, но
  конфиг — доверенный `workspace/games-configs`, массивы/строки ограничены схемой
  (замечание к будущим потребителям, отдельной записи не требует).
- **LLM-границы:** не применимо — LLM в шаге не участвует, отчёт/состояние
  детерминированы, секретов/ключей в коде и диффе нет.
- **Сеть, Docker, зависимости:** новых зависимостей/изменений `package.json`/
  lock-файла нет; сетевых вызовов в новых модулях нет; `Dockerfile`/`docker-compose`
  не менялись; оракул остаётся dev-only в `services/extractor/src/oracle/`
  (`openLogic` — dev-конфигурация, в `RemakePack`/web-сборку не переносится).
- **Утечки и юридический периметр:** в диффе только код/документация/сценарий
  `dune-gameplay` (кадры, кнопки, ожидания, id сущностей из таблиц — без байтов ROM/
  ассетов, без `workspace/extracted/`, `workspace/roms/`, golden-байтов, ключей).
  Абсолютных путей нет: ошибки/`mismatches` содержат пути zod-полей и значения
  состояния, `verifyOpenLogicScenario` пишет `game`/`scenarioId`/состояние/warnings
  (`stopReason`, `pc` эмулятора), не файловые пути. `OpenLogicValidationError` —
  только полевые пути.

## Пробелы тестов безопасности

- Нет теста на валидную модель с крупным зданием (`footprint * cellWidth > 1024`) и
  `session.state`/`snapshot`/`runOpenLogicScenario` (P2-1) — сейчас бросает исключение.
- Нет теста на ресурс с id `constructor`/`toString`/`valueOf` для
  `computeOpenPassiveIncome`/`computeOpenStorageBonus`/`canOpenStartProduction` и
  сценария с таким ресурсом (P2-2).
- Нет стресс/бюджетных тестов: `findOpenPlacementCell` на большой карте и крупной
  сущности, повторная завершённая очередь производства без свободной клетки,
  `spawn count=1024` × `repeat.maxWaves=1000` без места, смена целевой клетки у
  движущихся целей (Dijkstra/`pathCache`), лимит памяти кэша путей (P2-3).
- Нет теста на прямой вызов `new OpenLogicSession(model, { viewport: { width: NaN, ... },
  initialState: ... })` с невалидными/бесконечными значениями (P2-4).
- Нет негативных тестов схем на `__proto__` во всех новых записях (`spawns`,
  `collectedResources`, `initialState.resources`, ожидания `spawns/resources`) и на
  превышение `entities/production/spawns` в `expected`/`initialState` (схемой
  покрыто, но в тестах проверено не всё; часть пробелов уже в `TD-143`).
- Нет теста на согласованность «валидная `game-model` → `runOpenLogicScenario` не
  бросает, а возвращает отчёт» для граничных размеров юнитов/зданий/карты (P2-1/P2-3).
