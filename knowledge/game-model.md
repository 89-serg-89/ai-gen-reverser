# Data-driven игровая модель (этап 17.1)

Общий контракт игровой модели ремейка без ветвлений по id игры. Модуль
`packages/contracts/src/game-model.ts` (браузерно-безопасен, только zod) описывает
карту/сетку, юнитов и здания, ресурсы/экономику, цели миссии, победу/поражение,
спавн/волны и кооперацию сцен, а также детерминированную оценку условий и исхода
миссии. Модель — данные; исполнение и правка логики поверх неё (17.3–17.6)
используют контракт как источник истины.

## Документ `game-model` v1

`gameModelSchema` (`.strict()`, `schemaVersion: 1`, `format: "game-model"`):

- `game` — id игры; `maps` (1..32), `resources` (≤128), `economy`, `units` (≤512),
  `buildings` (≤256), `missions` (1..64), `startMission?`, `scenes`, `warnings[]`.
- **Карта/сетка** `maps.<id>`: `width`×`height` клеток (1..256), `cellWidth`/
  `cellHeight` (px, по умолчанию 8), `terrain` (запись `{ name?, passable, buildable,
  movementCost }`), `cells` — terrain id row-major (длина ровно `width*height`),
  `zones[]` (`{ id, kind: start|goal|spawn|resource|custom, x, y, width, height,
  resource? }` в клетках; зона должна лежать внутри карты, id уникальны).
- **Ресурсы/экономика**: `resources.<id> { name?, initial, max?, color? }` (`max >=
  initial`), `economy { buildQueueMax (1..64, по умолчанию 8) }`; стоимость юнитов/
  зданий (`cost`), хранение (`storage`) и пассивный доход (`incomePerSecond`) зданий
  ссылаются на объявленные ресурсы.
- **Юниты** `units.<id>`: `name?`, `sprite?`, `animation?`, `faction`, `hp`, `stats`
  (числовые доп. характеристики), `speed`, `attackRange?`, `width`/`height` (px),
  `movement: ground|air|static`, `cost`, `buildTimeMs`, `produces?`, `requires?`,
  `tags?`.
- **Здания** `buildings.<id>`: `name?`, `sprite?`, `animation?`, `faction`, `hp`,
  `stats`, `footprint { width, height }` (клетки), `cost`, `buildTimeMs`,
  `produces?`, `requires?`, `storage?`, `incomePerSecond?`, `tags?`.
  Id юнитов и зданий не должны пересекаться; `produces`/`requires` ссылаются на
  существующие типы, `cost`/`storage`/`incomePerSecond` — на ресурсы.
- **Миссии** `missions.<id>`: `name?`, `mapId`, `playerUnitType?`, `placements[]`,
  `resources?`, `variables`, `objectives[]`, `victory`, `defeat`, `spawns[]`, `scripts[]`,
  `scenes?`.
  - `resources?` (20.3): переопределение стартовых ресурсов миссии поверх
    `model.resources.<id>.initial` (ключи должны быть объявлены в `resources`, значения
    0..1e9; лимит 128 ключей). Используется `OpenLogicSession` и
    `createInitialGameModelContext(model, missionId)`.
  - `placements[]`: `{ id?, type, faction?, stats?, x+y | cell | zoneId }` — ровно одна
    форма позиции (взаимоисключающие); `type` из units/buildings; `faction?` (20.3)
    переопределяет фракцию экземпляра (по умолчанию — фракция типа, это позволяет одному
    типу юнита/здания быть и player, и enemy, и neutral); id размещений уникальны
    в миссии; `x/y` — пиксели в границах карты, `cell` — клетка, `zoneId` — зона.
  - `objectives[]`: `{ id, title?, description?, kind: primary|bonus, condition,
    failCondition? }`, id уникальны. Условие цели может ссылаться на
    `objectiveComplete`/`objectiveFailed` только на **объявленные раньше** цели
    (детерминированный порядок вычисления).
  - `victory`/`defeat`: `{ mode: all|any (по умолчанию all), conditions[] }`.
    `mode` для `defeat` по умолчанию `all` в схеме; для семантики «любое поражение»
    укажите `"any"` явно. Поражение приоритетнее победы.
  - `scripts[]` (этап 17.5): `{ id, trigger, repeat? { everyMs, maxRuns }, actions[] }`
    (≤64 скриптов, ≤16 действий, уникальные id). `trigger` — `time { atMs }` |
    `condition { condition }` | `manual`; действия: `setVariable { name, op: set|add|sub,
    value }`, `addResource { resource, amount }` (отрицательный расход), `collectResource
    { resource, amount }` (пополняет `collectedResources` и ресурс с учётом предела
    хранения), `spawn { spawnId }` (ссылается на `spawns[]`), `message { text }` (≤256),
    `finishMission { outcome: victory|defeat }`. Условия триггеров проверяются теми же
    правилами (`visitCondition`), ссылки на spawn/resource — перекрёстно; глубина/узлы
    условий проверяются preflight-ом и для скриптов. Исполнение — в `knowledge/open-logic.md`.
  - `spawns[]`: `{ id, trigger, units[]?, buildings[]?, repeat? }`. `trigger`:
    `{ kind: "time", atMs }` | `{ kind: "condition", condition }` |
    `{ kind: "manual" }`. Записи волны — `unitType`/`buildingType`, `faction?` (20.3,
    переопределение фракции заспавненного экземпляра), `count`,
    позиция (`x+y | cell | zoneId`), `delayMs`. `repeat { everyMs, maxWaves }`.
    На миссию — не более 4096 юнитов и 512 зданий суммарно по спавнам.
- **Кооперация сцен**: `scenes` (`title/menu/select/briefing/hud/level/victory/
  defeat` → scene id) — значения по умолчанию для фаз; `missions.<id>.scenes`
  переопределяет фазы конкретной миссии. `resolveGameModelScenes(model, missionId)`
  сливает их, `listGameModelSceneIds(model)` собирает все ссылки на сцены.

### Условия (`GameModelCondition`)

Рекурсивное дискриминированное объединение по `kind`:

| kind | Поля | Истинно, когда |
| --- | --- | --- |
| `entityDefeated` | `faction?`, `entityType?`, `count` (деф. 1) | число сущностей с `alive: false` по фильтру ≥ `count` |
| `entityAlive` | `faction?`, `entityType?`, `placementId?`, `atLeast` (деф. 1) | живых по фильтру ≥ `atLeast` |
| `entityInZone` | `zoneId`, `faction?`, `entityType?`, `atLeast` | живых в зоне ≥ `atLeast` |
| `resourceAtLeast` | `resource`, `amount` | текущий запас ≥ `amount` |
| `resourceCollected` | `resource`, `amount` | суммарно собрано ≥ `amount` |
| `entitiesBuilt` | `entityType?`, `entityKind: unit\|building\|any`, `faction?`, `count` | произведённых/построенных (`built: true`) ≥ `count` |
| `timeElapsed` | `ms` | `elapsedMs >= ms` |
| `variable` | `name`, `op: == != < <= > >=`, `value` | сравнение переменной (отсутствующая = 0) |
| `objectiveComplete`/`objectiveFailed` | `objectiveId` | статус цели в контексте |
| `allOf`/`anyOf` | `conditions[1..16]` | все/любое |
| `not` | `condition` | отрицание |

Проверка ссылок: `entityType` существует в units/buildings; `placementId` объявлен
в placements миссии; `zoneId` — в зонах карты миссии; `resource` — в resources;
`objectiveId` — в objectives (с учётом правила «раньше» для целей). Глубина дерева
≤ 8, узлов ≤ 128 (оба предела проверяются в `validateGameModel`).

### Детерминированная оценка

`packages/contracts/src/game-model.ts` экспортирует чистые функции:

- `validateGameModel(input)` / `parseGameModel` / `parseGameModelJson` — валидация
  схемы и перекрёстных ссылок с понятными ошибками (`path: message`).
- `evaluateGameModelCondition(condition, context, model, mission)` — оценка условия
  по снимку `GameModelEvaluationContext` (`elapsedMs`, `variables`, `resources`,
  `collectedResources`, `entities[]`, `objectives`). Сущность снимка:
  `{ id?, type, kind: unit|building, faction, alive, built?, x?, y?, zoneId? }`;
  `entityInZone` использует `zoneId` либо клетку по `x/y` (левый верхний угол).
- `evaluateGameModelObjectives(model, mission, context)` — статусы целей
  (`pending`/`complete`/`failed`) в порядке объявления; `failCondition` проверяется
  раньше `condition`. Оценка stateless: статус считается по текущему снимку и может
  вернуться из `complete` в `pending`, если условие перестало выполняться; для
  «залипающих» целей вызывающий код сохраняет статус в `context.objectives`.
- `evaluateGameModelSpawnTrigger(trigger, context, model, mission)` — `time`/
  `condition`; `manual` всегда `false` (запускается вызывающим кодом).
- `evaluateGameModelMission(model, missionId, context)` — `{ objectives, victory,
  defeat, status: pending|victory|defeat, victoryConditions, defeatConditions }`;
  поражение приоритетнее победы.
- `createInitialGameModelContext(model, missionId?)` — стартовый контекст (ресурсы
  из `initial`); с `missionId` добавляет `mission.resources`-переопределения, переменные
  миссии и цели в статусе `pending`.

## Интеграция в пак и рантайм (17.1)

- **Remake Pack:** `RemakePack.gameModel?: assetPath` (ссылка на JSON-ассет,
  `asset kind: "game-model"`, `mediaType: "application/json"`); `parseRemakePack`
  требует, чтобы путь был объявлен в `assets[]`.
- **Builder:** если существует `extracted/<game>/game-model/game_model.json`,
  валидирует его (`validateGameModel`), проверяет `game` и копирует в
  `assets/game-model/game_model.json`; битый/чужой файл — `warning` и пропуск
  (`gameModel.data: ...; skipped`), пак собирается без модели.
- **Runtime:** `main.ts` загружает `pack.gameModel` (`parseGameModelJson`), сверяет
  `game` и передаёт модель в `createGameSlice` (`GameAdapterContext.gameModel`).
- **Studio:** `studio-headless.ts` (ошибка при отсутствии/невалидности/чужом `game`)
  и `studio-workspace.ts` (timeline; warning и пропуск при проблеме) загружают модель
  и передают её в `createGameSlice`, чтобы предпросмотр/регрессия совпадали с
  браузерной сборкой.
- **Generic-адаптер (`services/studio/src/games/generic.ts`):** при наличии модели
  строит `GameSliceDefinition` из выбранной миссии (`startMission` или первая по
  порядку): сущности из `units`/`buildings` (`hp` → `stats.hp`, footprint здания ×
  размер клетки), начальные размещения (`x+y`/`cell`/центр `zoneId`), переменные,
  сцены (`resolveGameModelScenes` поверх потока экранов), `labels.missionName`.
  Условия миссии сводятся к ограниченным `GameSliceRules` (`entityInZone` →
  `reachGoal` с прямоугольником зоны, `timeElapsed` → `surviveMs`/`timeout`,
  `entityDefeated` врага → `defeatEnemies`, `resourceCollected` → `collectAll`,
  поражение игрока → `playerDead`); при отсутствии модели адаптер работает по
  `gameplay.json` как раньше. Совместимый маппинг раскрывает `allOf`/`anyOf`
  одинаково (без учёта `mode`) и не разворачивает `not` — это приближение для
  существующего `GameRuntime`; полная семантика — через `evaluateGameModelMission`.

## Ограничения (17.1–17.6)

- Контракт и оценка условий — декларативная модель; экстрактор реальных таблиц
  Dune (`17.2`) — `services/extractor/src/core/game-model-extract.ts`
  (`knowledge/game-model-extraction.md`), открытые функции потока меню/миссий,
  ввода/выделения, камеры/карты и HUD (`17.3`) — `packages/runtime/src/remake/open-logic.ts`
  (`knowledge/open-logic.md`), движение/приказы, бой, экономика/постройка и ИИ
  противника (`17.4`, там же), скрипты миссий, правила победы/поражения и
  диспетчер `native/open/override` (`17.5`, `knowledge/function-dispatch.md`);
  правка логики в Studio через `patches`/`overrides` и регрессия «до/после»
  (`17.6`, `knowledge/studio-logic.md`). Извлечённые миссии пока не декодируют
  размещения/байткод сценариев; сценарные сущности для сверки 17.4 задаются
  `initialState.entities` (dev-сценарии).
- `GameRuntime` пока не исполняет произвольные условия/волны модели: generic-адаптер
  отображает поддерживаемое подмножество в существующие правила (вложенные условия
  `not` в маппинг не разворачиваются), а полная оценка доступна через функции
  контракта. `evaluateGameModelMission` не моделирует производство/доход — вызывающий
  код передаёт актуальный снимок. `repeat { everyMs, maxWaves }` — декларация
  расписания волн; планировщик повторений/таймеров (какая волна и когда) —
  открытая логика `17.4` (`OpenLogicSession.stepSpawns`, `triggerSpawn`;
  `delayMs` пока не моделируется — TD-142), контракт проверяет только форму и пределы.
- Studio headless/timeline (`studio-headless.ts`, `studio-workspace.ts`) загружают
  `pack.gameModel` так же, как браузерный `main.ts`, поэтому предпросмотр/регрессия
  и сборка используют один и тот же срез; битая/чужая модель в Studio даёт warning
  (timeline) или ошибку headless-прогона.
- Ссылки `scenes` модели проверяются только на синтаксис id; сверка с `pack.scenes`
  выполняется адаптером (несуществующая сцена игнорируется) и может быть добавлена
  в Builder/Studio на следующих шагах.
- Защита входа: `validateGameModel`/`parseGameModel` до рекурсивного zod-разбора
  итеративно проверяют глубину/узлы условий (те же пределы 8/128); лимит размера
  JSON-документа — `GAME_MODEL_MAX_JSON_BYTES` (2 000 000 байт) в
  `parseGameModelJson` и Builder; записи (`terrains/stats/cost/storage/
  incomePerSecond/variables/resources/units/buildings/maps/missions`) ограничены
  по числу ключей; поиск миссий/статусов/ресурсов идёт только по собственным ключам
  (`Object.hasOwn`).
