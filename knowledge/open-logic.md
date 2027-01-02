# Открытые функции 17.3–17.6: поток/ввод/камера/HUD, движение/бой/экономика/ИИ, скрипты миссий и правка в Studio

Читаемые открытые функции поверх `game-model` (без ветвлений по id игры):
- **17.3** — поток меню/миссий, ввод и выделение, камера/карта, HUD;
- **17.4** — движение и приказы, бой, экономика и постройка, ИИ противника и волны спавна;
- **17.5** — скрипты миссий, правила победы/поражения; диспетчер `native/open/override`
  описан в [function-dispatch.md](function-dispatch.md);
- **17.6** — правка логики в Studio через `patches`/`overrides` и регрессия «до/после»
  по сценарию описана в [studio-logic.md](studio-logic.md).

Контракт — `packages/contracts/src/open-logic.ts` (браузерно-безопасен, только zod),
реализация — `packages/runtime/src/remake/open-logic.ts` + чистые функции
`packages/runtime/src/remake/open-logic-sim.ts`, сверка с оракулом —
`services/extractor/src/oracle/open-logic-verify.ts`. Документ дополняет
[game-model.md](game-model.md) и [game-model-extraction.md](game-model-extraction.md).

## Открытые функции

`OPEN_LOGIC_FUNCTIONS` — каталог функций по девяти подсистемам (`menu-flow`,
`input-selection`, `camera-map`, `hud`, `movement-orders`, `combat`,
`economy-build`, `enemy-ai`, `mission-scripts`).

### 17.3: поток, ввод, камера, HUD

- **Поток меню/миссий (`menu-flow`).** `listOpenMissionGroups(model)` группирует миссии
  по дому/префиксу id (`<house>_mission<N>`, иначе `default`) и метке из имени
  (`House Atreides: Mission 1` → `House Atreides`). `resolveOpenMissionSelection(model,
  optionIndex, missionIndex)` детерминированно выбирает дом и миссию с заворачиванием
  индексов. `OpenLogicSession.step(inputMask)` ведёт автомат
  `title → menu → select → briefing → level ⇄ pause → victory/defeat`:
  подтверждение — `A`/`Start`/`C` (Dune использует `C`), отмена — `B`; в `select`
  `left/right` меняют дом, `up/down` — миссию внутри дома; на `level` `Start` — пауза;
  кнопки срабатывают по фронту нажатия (`mask & ~prevMask`), удержание не повторяет
  переход. `finishMission(outcome)` и автоматические правила победы/поражения — 17.5.
- **Ввод и выделение (`input-selection`).** Курсор — клетка карты в пиксельных
  координатах (`cursor.x/y = cell * cellWidth/Height`), `moveOpenCursor` двигает его
  на клетку и ограничивает картой, `selectOpenEntityAt` выбирает живую сущность под
  курсором (приоритет игрока, затем стабильный порядок id), `cycleOpenSelection`
  переключает живых юнитов игрока по id. На `level`: `A` — выбрать под курсором,
  `B` — снять выделение, `C` — циклически переключить юнита.
  - **17.4, комбо-ввод на `level`:** `A+B` — приказ выбранной сущности игрока по
    клетке курсора: если под курсором враг — `attack` по его id, иначе `move` в
    точку курсора; `B+C` — `hold` выбранной сущности. Одиночные `A/B/C` сохраняют
    поведение 17.3.
- **Камера/карта (`camera-map`).** `computeOpenCamera` центрирует камеру на выбранной
  сущности, иначе на игроке (`playerUnitType` или первый игрок), иначе на курсоре, и
  ограничивает `[0, mapSize - viewport]`; при карте меньше вьюпорта — `{0,0}`.
  `resolveOpenCamera` — чистая часть без выбора цели. Вьюпорт задаётся сценарием
  (по умолчанию `320×224`).
- **HUD (`hud`).** `buildOpenHud` формирует структурированный HUD: `title`,
  `missionName`, `selectedLabel` (имя/тип + HP юнита), `resources[]` из
  `model.resources` (`value` из состояния, `max` из модели), `objectives[]` со
  статусами через `evaluateGameModelObjectives` (условия/`failCondition` из
  `game-model`, теперь с `built` и `collectedResources`), `lines[]` (миссия, ресурсы,
  выделение, цели, таймер/выбор); строки очищаются от управляющих символов и
  ограничены 256 символами, строк ≤64.

### 17.4: движение/приказы, бой, экономика/постройка, ИИ

- **Движение и приказы (`movement-orders`).** Приказ `OpenLogicOrder`:
  `{ kind: "move", x, y } | { kind: "attack", targetId } | { kind: "hold" } |
  { kind: "stop" }` (`openLogicOrderSchema`, `.strict()`, взаимные ограничения полей).
  - `planOpenPath(map, from, to, maxExpansions?)` — детерминированный Dijkstra по
    4 соседям: проходимость `terrain.passable`, стоимость шага `movementCost`,
    стабильный порядок при равной стоимости, лимит расширений `8192` (иначе `null`);
    `{ cells, cost }` без стартовой клетки.
  - `issueOpenOrder(order, entity, entities, map, model?)` проверяет и нормализует
    приказ: `move` — только живой юнит, координаты клампятся к пиксельным границам
    карты; для наземного юнита путь должен существовать, `air` путь не требует,
    `static`/speed≤0 — отказ; `attack` — живая цель другой фракции, не сама сущность;
    `hold`/`stop` — без полей. `OpenLogicSession.issueOrder` выдаёт приказы только
    живым сущностям игрока, `orderSelected(kind, target?)` — выбранной.
  - `advanceOpenMovement(entity, destination, map, dtMs, model)` двигает сущность со
    скоростью `unit.speed` (px/с) к точке; наземный юнит делит скорость на
    `movementCost` клетки, `air` игнорирует местность; координаты округляются до
    1/1000 px. Сессия ведёт наземный юнит по клеткам пути (кэш пути на сущность;
    недостижимая цель кэширует отказ), `air` — напрямую; по достижении `move`
    приказ сбрасывается в `null`.
  - `hold`/`stop` останавливают движение (юнит может авто-атаковать в радиусе).
- **Бой (`combat`).** `computeOpenDamage(attacker, target, model)` =
  `max(1, round(stats.damage - stats.armor))` при `stats.damage > 0`, иначе `0`.
  `entityAttackRangePx` = `attackRange` (или `stats.range` здания) в клетках ×
  `cellWidth`; `reloadTicks` из `stats` трактуется как кадры 60 Гц
  (`min(10 000 000, max(1, round(reloadTicks * 1000/60)))` мс при `reloadTicks > 0`;
  ≤0/не задан → 0). `findOpenAttackTarget` выбирает
  ближайшую живую враждебную сущность (нейтральные не враждебны по умолчанию;
  при равенстве — меньший id). `resolveOpenCombatTick(attacker, target, model, map,
  dtMs)` уменьшает кулдаун, при `cooldown <= 0`, дистанции центров ≤ радиуса и
  ненулевом уроне наносит урон, обнуляет/сбрасывает `alive` и приказ цели при
  `hp = 0`, ставит кулдаун `reloadMs`. Сессия: приказ `attack` сближает до радиуса
  (наземный — по пути), затем бьёт цель; без приказа вооружённые сущности/здания
  авто-атакуют в радиусе (поиск цели ограничен каждым 10-м кадром, чтобы не
  сканировать всех противников каждый кадр). Гибель цели снимает `attack`-приказы
  всех, кто её бил, и очищает выделение.
- **Экономика и постройка (`economy-build`).**
  - `computeOpenPassiveIncome(model, entities)` — суммарный `incomePerSecond` живых
    зданий игрока; `computeOpenStorageBonus` — прибавка `storage` к пределу хранения
    (если у ресурса задан `max`). Начисление в сессии — целочисленный накопитель
    `1/600000` ресурса (прибавка за кадр `round(income * 10000)`), перевод в целые
    единицы по мере накопления, ограничение `max + storage` и `1e9`.
  - `canOpenStartProduction(producer, type, entities, model, resources, queueCount)`:
    производитель — живая сущность игрока; если у него объявлен `produces`, тип должен
    входить в список, если `produces` не объявлен (как в извлечённой Dune-модели) —
    производить может любое живое здание игрока; `requires` должны быть живыми
    сущностями той же фракции; очередь ограничена `economy.buildQueueMax`; стоимость
    списывается при постановке. `findOpenPlacementCell(map, entities, widthCells,
    heightCells, origin, { buildable? })` ищет ближайшую свободную клетку (сетка
    занятости по живым сущностям; для зданий — `buildable`-местность, для юнитов —
    проходимую); при отсутствии места завершённая очередь ждёт.
  - `OpenLogicSession.startProduction(producerId, type)` списывает стоимость,
    добавляет запись `{ id: "prod_N", producerId, type, kind, progressMs: 0,
    buildTimeMs }`; за каждый кадр `level` прогресс растёт на `round(1000/60)` мс,
    при завершении создаётся сущность с `built: true` (учитывается условием
    `entitiesBuilt`) рядом с производителем; гибель производителя отменяет его
    очередь. `collectedResources` пополняется скриптами `collectResource` (17.5).
- **ИИ противника и спавн (`enemy-ai`).**
  - `planOpenEnemyAi(entity, entities, model)` — для живого enemy-юнита со скоростью
    > 0 выбирает ближайшую живую сущность игрока (`attack targetId`), иначе `hold`;
    здания/нейтральные/неподвижные — `hold`. Сессия пересчитывает приказы ИИ каждые
    `30` кадров `level` (первый — на кадре 1), не сбрасывая уже выданный тот же
    `attack`-приказ; игрок может перехватить управление своим юнитом приказом.
  - Волны `mission.spawns`: `time`/`condition`-триггеры проверяются через
    `evaluateGameModelSpawnTrigger` с контекстом `{ elapsedMs, variables, resources,
    collectedResources, entities }`; `repeat { everyMs, maxWaves }` планирует
    `nextMs` (ограничен `10 000 000 000` мс; `waves ≤ 1000`); `manual` запускается
  `OpenLogicSession.triggerSpawn(spawnId)`, каждая ручная волна — отдельный вызов
  (`nextMs` для manual остаётся `null`). Спавн
    соблюдает `count`, `x/y`/`cell`/центр `zoneId`, ищет свободную клетку рядом с
    точкой (занятые/неподходящие по местности пропускаются), создаёт сущности с
    `built: false` и стабильными id `<type>_spawn_<N>`; прогресс хранится в
    `state.spawns[spawnId] = { waves, nextMs }`. `delayMs` записей спавна пока не
    моделируется (TD-142).
- **Скрипты миссий и правила победы/поражения (`mission-scripts`, 17.5).**
  - Скрипты миссии (`mission.scripts[]` из `game-model`, см. `knowledge/game-model.md`)
    исполняются каждый кадр `level` в порядке объявления: для `time`/`condition`-триггера
    первая волна срабатывает по `evaluateGameModelSpawnTrigger` с контекстом `{ elapsedMs,
    variables, resources, collectedResources, entities }`; `repeat { everyMs, maxRuns }`
    планирует `nextMs` (ограничен `10 000 000 000` мс), `manual` в `step` не запускается —
    только `OpenLogicSession.triggerScript(scriptId)` в фазах `level`/`pause` и только для
    `trigger.kind === "manual"` (для time/condition-скриптов метод возвращает `false`;
    каждая ручная волна — отдельный вызов, `nextMs: null`, лимит `maxRuns`). Условия
    каждого скрипта кадра пересобираются по актуальному состоянию (видят действия
    предыдущих скриптов того же кадра). Прогресс — `state.scripts[scriptId] = {
    runs, nextMs }`.
  - Действия скрипта применяются по порядку: `setVariable` (`set`/`add`/`sub`, кламп
    ±`1 000 000 000`, ≤128 переменных), `addResource` (кламп ±`1 000 000 000`; при
    положительном приросте — предел `max + storage`), `collectResource` (пополняет
    `collectedResources` до `1 000 000 000` и ресурс с пределом хранения),
    `spawn` (запускает волну `mission.spawns[spawnId]` с учётом `repeat.maxWaves`),
    `message` (строка ≤256, хранятся последние 32 в `state.messages`, последние 4 идут
    в HUD `Msg: ...`), `finishMission` (переводит `level` → `victory`/`defeat` и
    прерывает оставшиеся действия/скрипты кадра).
  - **Правила миссии:** при `rules: "auto"` (по умолчанию) после симуляции кадра
    (доход → производство → спавн → ИИ → движение → бой → скрипты → правила)
    `evaluateGameModelMission` считает цели и `mission.victory/defeat` по текущим
    `variables/resources/collectedResources/entities`; `defeat` приоритетнее `victory`,
    фаза становится `victory`/`defeat`, событие шага возвращает `outcome`. При
    `rules: "manual"` авто-проверка отключена (полезно сценарным прогонам механики и
    отложенным правилам); `finishMission(outcome)` и скрипт `finishMission` работают в
    обоих режимах.
  - Порядок шага уровня `level` (1/60 с): приращение `missionTimeMs`
    (`round(prev + 1000/60)`), доход → производство → спавн волн → ИИ (каждые 30
    кадров) → движение → бой → скрипты миссий → правила → HUD/камера. В `title/menu/
    select/briefing/pause/victory/defeat` симуляция не идёт. `Start` на `level` — пауза
    без тика.
  Все списки ограничены: сущности ≤256 (лишние `placements` отбрасываются с warning
  в отчёте сценария), очередь производства ≤256, записей `spawns` ≤64, размеры
  сущностей ≤32 768 px (footprint здания × `cellWidth/Height`), `cooldownMs` ≤10 000 000,
  `nextMs` ≤10 000 000 000. Конструктор `OpenLogicSession` валидирует `viewport` и
  `initialState` (`validateOpenLogicViewport`/`validateOpenLogicInitialState`,
  `OpenLogicValidationError`).

Состояние `OpenLogicState` (`openLogicStateSchema`) — `phase`, `optionIndex`,
`missionIndex`, `missionId`, `selectedEntityId`, `cursor`, `camera`, `resources`,
`missionTimeMs`, `hud`, а также поля 17.4 (со значениями по умолчанию, чтобы
старые отчёты читались): `entities[]` (`id/type/kind/name?/faction/x/y/width/height/
alive/hp/maxHp/built/order/cooldownMs`), `production[]`, `spawns{}`,
`collectedResources{}`; поля 17.5: `variables{}` (из `mission.variables` + скрипты),
`messages[]` (≤32), `scripts{}` (`{ runs, nextMs }`). Сущности миссии строятся из
`placements` (`x+y`/`cell`/центр `zoneId`), размеры — из юнита или footprint здания.
Время миссии идёт только в `level` (фиксированный шаг 1/60 с, `missionTimeMs`
округляется).

## Скриптовые сценарии (`remake.openLogic`)

`GameRemakeConfig.openLogic` (`openLogicConfigSchema`, до 16 сценариев):

- сценарий `{ id, frames (1..60000), region? ("ntsc"|"pal"), viewport? {width,height},
  rules? ("auto"|"manual", по умолчанию auto), initialState?, events?, checkpoints (1..64) }`;
- `events[]` — `{ frame, buttons[] }` с кнопками `up/down/left/right/a/b/c/start`
  (комбо `A+B`/`B+C` задаются массивом кнопок), строго по возрастанию уникальных
  кадров, без дублей кнопок; состояние держится до следующего события;
- `initialState` — `phase`, `optionIndex`, `missionIndex`, `cursor`,
  `selectedEntityId`, `missionTimeMs`, `resources`; с 17.4 также `entities?`
  (`{ id?, type, x+y | cell, hp?, faction?, order? }`, ≤256; заменяют размещения
  миссии для сценарной сверки, `faction` — переопределение фракции модели) и
  `production?` (`[{ producerId, type }]` — начальная очередь, стоимость списывается
  сразу); с 17.5 — `variables?` (переопределение переменных миссии, ≤128) и
  `collectedResources?` (начальные собранные ресурсы);
- `checkpoint` — `{ id?, frame, expected, checkFrame? (true), minMatchRatio? (0.99) }`,
  `expected` — частичное строгое ожидание состояния (`OpenLogicStateExpectation`:
  фазы/индексы/missionId/выделение/координаты курсора и камеры/ресурсы/часть HUD,
  `entities?` — частичные ожидания по id: `type/kind/faction/alive/hp/x/y/built/
  order/cooldownMs`, `entityCount?` — точное число, `production?`/`spawns?` —
  точное сравнение, `collectedResources?`/`variables?` — по ключам, `messages?`/
  `scripts?` — точное сравнение).

`runOpenLogicScenario(model, scenario)` прогоняет сценарий без эталона и возвращает
валидированный отчёт `open-logic` v1 (`openLogicReportSchema`): по каждому checkpoint
— снимок состояния, `statePassed`, `mismatches[]` (`path: expected ..., got ...`,
усечены до 512 символов), `frameCheck` (по умолчанию `compared: false, passed: true`);
`passed` — все проверки состояния/кадра и согласованность отчёта. `warnings[]` —
усечение `placements` до 256 сущностей и прочие предупреждения.

Секция `remake.openLogic` — конфигурация скриптовых сценариев сверки/регрессии.
С 17.6 `exportRemakePack` валидирует её (`validateOpenLogicConfig`) и переносит
сценарии в `BasePack.openLogic.scenarios[]` (ошибка — warning, секция пропускается);
потребители — `verifyOpenLogicScenario` (dev-only оракул), `runOpenLogicScenario`
и Studio-регрессия «до/после» (`POST /studio/<game>/api/logic-regression`,
[studio-logic.md](studio-logic.md)).

`verifyOpenLogicScenario({ rom, model, scenario })` (dev-only, Extractor/oracle)
дополняет отчёт сверкой кадров: запускает встроенный `runM68kEmulator` и
`runOracle` с теми же событиями (маппинг кнопок как в screen-flow-сверке: `c → a`),
сравнивает кадры checkpoint через `compareVdpFrames` (3-битный RGB/alpha) с порогом
`minMatchRatio`, заполняет `frameCheck { compared, passed, matchRatio, width, height }`
и пересчитывает `passed`. Ранняя остановка эмулятора — warning в отчёте.
Ограничения сверки: маппинг кнопок `c → a` для оракула сейчас соответствует
Dune/screen-flow-сверке (для другой игры с отдельной кнопкой `c` кадры разойдутся;
обобщение — TD-141); запуск ограничен `maxSteps: 1e9` без отдельного бюджета
времени/шагов на кадр (TD-141).

## Dune и результаты

В `workspace/games-configs/dune.json` сценарии `openLogic` (рабочие сценарии механики
`dune-flow`/`dune-gameplay` используют `rules: "manual"`, новые `dune-victory`/`dune-defeat`
— `rules: "auto"`):

- **`dune-flow` (17.3)** — 6000 кадров, ввод из `remake.screens`, старт в `menu`:
  checkpoints `menu` (2200), `select` (2400), `briefing` (3000), `hud` (5900) с
  ожиданиями состояния (`atreides_mission1`, `optionIndex/missionIndex=0`, курсор
  `{0,0}`, камера по placements `y=40`/`y=72`, ресурс `credits=990`, выделение
  `unit_14` после `C` на 5900, HUD-имя миссии). Локальная сверка
  (`RUN_DUNE_OPEN_LOGIC=1`, ROM + оракул) даёт `passed: true`: состояние совпадает
  на всех checkpoint, совпадение кадров `menu` 0.9998, `select` 1.0, `briefing` 1.0,
  `hud` 0.9982 (порог 0.99).
- **`dune-gameplay` (17.4)** — 5250 кадров, сценарные сущности из реальных таблиц
  Dune (`const_yard` `yard`, `infantry` `inf1`, `raider_trike` `raid1` с
  `faction: "enemy"`), стартовая очередь `concrete` (списывает 5 кредитов; при
  `buildTimeMsPerTick=50` — 800 мс), вход в
  `level` по тем же событиям (2500/4100). Checkpoints: `enter` (4100 — только
  состояние: `level`, `missionTimeMs=0`, `credits=985`, 3 сущности, `prod_1`
  `concrete` 0/800), `tick` (4300 — `missionTimeMs=3400`, `inf1.hp=34`,
  `raid1.x=104` и `attack inf1`, кулдаун 119, очередь пуста — `concrete_built_1`
  построен), `built` (5200 —
  `missionTimeMs=18700`, `inf1` погиб от ИИ, `raid1` переключился на `yard`,
  `yard.hp=382`, построен `concrete_built_1` (`built: true`, клетка 4×3)). Локальная
  сверка с оракулом даёт `passed: true`: состояние совпадает на всех checkpoint,
  кадры `tick`/`built` — 1.0 (порог 0.99), кадр перехода `enter` не сверяется
  (`checkFrame: false`, совпадение 0.964 из-за переходного кадра).
- **`dune-victory` и `dune-defeat` (17.5)** — 10 кадров, `rules: "auto"`, старт в `level`
  на реальной миссии `atreides_mission1`: `dune-victory` с `credits=1000` выполняет
  квоту `resourceAtLeast` и на кадре 1 переходит в `victory`; `dune-defeat` без
  построек игрока (`entities: [infantry]`, `credits=0`) по реальному флагу
  `WinFlags=6` (игрок без построек) — в `defeat`. Локальная сверка с
  оракулом (`RUN_DUNE_OPEN_LOGIC=1`) даёт `passed: true`, кадр 1 совпадает (порог 0.99).
- **`dune-mission1-victory` и `dune-mission1-defeat` (17.6)** — первая миссия Dune
  от меню до победы/поражения на открытой логике: старт в `menu`, события
  `start → select → c → briefing → c → level`, сценарные сущности из реальных таблиц
  Dune (`const_yard`, `infantry`; для поражения — `const_yard` с `hp: 1` и
  `raider_trike` `faction: "enemy"`), `rules: "auto"` и реальная миссия
  `atreides_mission1` извлечённой модели. `dune-mission1-victory` (4200 кадров) на
  кадре 4110 приходит к `victory` по цели `resourceAtLeast credits 1000`;
  `dune-mission1-defeat` (5210 кадров) — к `defeat` по реальному условию «у игрока
  нет построек» (`WinFlags=6`, `LoseFlags=4`), после гибели `const_yard`.
  Оба сценария проходят без оракула на локальной модели (`tests/studio-logic.test.ts`).

## Кампания в браузере (этап 18.1)

Слой кампании поверх `OpenLogicSession` — `packages/runtime/src/remake/campaign.ts`
(`OpenLogicCampaign`). Он не знает id конкретной игры: дома и миссии берутся из
`listOpenMissionGroups(model)` / `game-model.missions`, прогресс — по дому.

- **Прогресс:** `CampaignProgress` (`remake-save-state`: `houses.<houseId>` с
  `completedMissions[]`, `unlockedMissionIndex`, `finaleReached`) создаётся
  `createInitialCampaignProgress(model)` (в каждом доме открыта только первая
  миссия), нормализуется `normalizeCampaignProgress(model, progress)` (новые дома,
  отбрасывание чужих/несуществующих миссий, префикс открытых миссий, финал по
  пройденной последней миссии) и отдаётся списком `listCampaignMissions` /
  `campaign.missions()`. Дома независимы: прохождение миссий alpha не открывает
  миссии beta. `OpenLogicSession` получает `isMissionAvailable`, поэтому в `select`
  стрелки ходят только по открытым миссиям (закрытые пропускаются), а `previousInputMask`
  не даёт удержанию кнопки сработать на следующем экране.
- **Переходы:** победа записывает миссию в `completedMissions`, открывает следующую
  (`unlockedMissionId`) и для последней миссии дома ставит `finaleReached`;
  подтверждение на экране победы ведёт в `briefing` следующей миссии или в фазу
  `finale` (если это последняя миссия дома), `B` — в `title`; поражение прогресс не
  меняет, подтверждение перезапускает миссию свежей сессией (`briefing`), `B` — в
  `title`; `B` из паузы — в `title`; выход из финала подтверждением/`B` — в `title`
  с сохранением прогресса. `finale` — фаза слоя кампании поверх `victory`-сессии
  (сцена `victory`, HUD «Campaign complete: <дом>», `Missions: N/N`).
- **HUD/события:** `campaign.hud()` расширяет HUD открытой логики строками дома/
  миссии в `select/menu` и подсказками фаз; `campaign.step(inputMask)` возвращает
  `{ phase, previousPhase, frame, timeMs, missionTimeMs, events, outcome?, finale }`,
  события `phase/sfx (cue)/missionComplete/missionFailed/finale` (аудио-привязка —
  в `main.ts` по паку, без ветвлений по id игры).
- **Сохранение/загрузка:** `campaign.saveState()`/`loadState()` используют формат
  `remake-save-state` v1 с `engine: "open-logic"` (`remakeCampaignSaveStateSchema`:
  `session` — `openLogicSessionStateSchema`, `progress`, `finale`, `finaleHouseId`).
  `OpenLogicSession.exportSessionState()`/`importSessionState()` сохраняют
  `OpenLogicState` и внутренние счётчики/накопители (`previousInputMask`,
  `levelFrame`, `nextProductionSeq/nextBuiltSeq/nextSpawnSeq`, `incomeAccumulators`,
  `rules`); кэш путей пересчитывается, после загрузки симуляция продолжается
  покадрово детерминированно. При загрузке проверяются `game`, форма прогресса,
  существование/незаблокированность миссии, типы сущностей, правило-режим и
  согласованность финала/финального дома. Legacy-снимок `GameRuntime` (`engine`
  отсутствует) разбирается прежним `parseRemakeSaveState`; общий
  `parseRemakeSaveStateDocument` (миграции контрактов) принимает оба вида.
  `viewport` в снимок сессии не входит: `importSessionState` пересчитывает
  производные (камеру) от viewport текущей сессии (в кампании он фиксирован из
  конструктора/пака); `normalizeCampaignProgress` при загрузке сохраняет
  переданный `unlockedMissionIndex` (клампится к числу миссий дома) — это
  позволяет импортировать/сидировать прогресс, открывая миссии без пройденных
  предыдущих; прогресс — локальное состояние пользователя, не доверенный ввод
  сети.
- **Браузерный `main.ts`:** при наличии `pack.gameModel` создаётся
  `OpenLogicCampaign` (без ROM/точного ядра); фазы рисуют сцены из `game-model.scenes`
  с фолбэком на `screenFlow`, `level/pause` — тайловый уровень + сущности модели
  (`entity-renderer`), музыка фаз/SFX — из `slice.audio` и SFX-пака (абстрактные
  cue `select/move/confirm/cancel/victory/defeat`), `?demo=1` подтверждает экраны
  раз в 24 шага до финала. `__remakeDebug` дополнительно отдаёт
  `getCampaignState()`, `getCampaignProgress()`, `getCampaignMissions()`,
  `getCampaignHud()`, `getOpenLogicState()`; `saveState/loadState` работают с кампанийным save state, а
  `getSnapshot/getPhase/getLogicState` — с состоянием кампании (`defeat` маппится в
  `gameOver`, `finale` — в `victory` для совместимости `GameRuntime`-снимка). Без
  `gameModel` остаётся прежний generic `GameRuntime` (обратная совместимость
  синтетических E2E/headless-фикстур).

## Сквозной браузерный E2E кампании (этап 18.2)

- Семантика кампании и сохранений не изменилась (18.1): браузерный E2E проверяет её на
  синтетической `game-model` без `core/`/native-сцены в сборке `remake-project` (правовой
  контур, `functionDispatch`, бюджеты, `warnings: []`), проходит титул → меню → все миссии
  дома → финал клавиатурой с прогрессом/блокировкой миссий/HUD/событиями/save-load кампании
  и нулевыми ошибками/предупреждениями. Сценарий и список проверок —
  [browser-testing.md](browser-testing.md), раздел «Сценарии», п. 5.
- **Фронт нажатия в save state:** в фазах `victory`/`defeat`/`finale` кампания обрабатывает
  подтверждение сама и не вызывает `session.step()`, поэтому в сессии мог остаться устаревший
  `previousInputMask`. `OpenLogicCampaign.saveState()` пишет в `session.previousInputMask`
  авторитетный счётчик кампании; иначе после `loadState` удержанная до сохранения кнопка
  требовала бы лишнего отпускания. Регрессия — `tests/campaign.test.ts`.
- `__remakeDebug` дополнен `getCampaignHud()` (финальные строки HUD для E2E); обвязка
  `scripts/browser-harness.mjs` отдаёт поля кампании в `getRemakeDebugState`.

## Реальная кампания Dune 27 миссий (20.3)

- **Данные:** `game-model-extraction` с `scenarioFormat: "genesis-scenario-v1"` извлекает
  для всех 27 `SCEN*.INI` реальные `placements` (юниты/структуры/стены с `faction`),
  `spawns` (подкрепления домов, `time`-триггеры, `repeat.maxWaves = repeatMaxWaves`),
  стартовые `resources` (кредиты игрока: 990..2500), квоту (`Q`) и `victory`/`defeat`
  из `LoseFlags`/`WinFlags` (см. [game-model-extraction.md](game-model-extraction.md)).
  `placement.faction` и `spawn.units[].faction` переопределяют фракцию экземпляра
  (один тип юнита/здания может быть и у игрока, и у врага; дом Sandworm — `neutral`);
  `mission.resources` переопределяет стартовые ресурсы (`OpenLogicSession` и
  `createInitialGameModelContext`).
- **Экономика/тайминги:** в Dune-конфиге явно заданы модельные параметры кампании:
  `Refinery.incomePerSecond.credits = 300` (пассивный аналог добычи спайса),
  `buildTimeMsPerTick = 50` и `repeatMaxWaves = 1`; в `game-model-extraction`
  это помечено как `config`-параметры, а не ROM-данные.
- **Публичное управление кампанией:** `OpenLogicCampaign.issueOrder(entityId, order)` и
  `startProduction(producerId, typeId)` делегируют соответствующие методы
  `OpenLogicSession` (нужны локальному автоигроку и внешним сценариям).
- **Локальный автоматический прогон:** `tests/helpers/dune-campaign-runner.ts`
  (`runDuneHouseCampaign`) извлекает модель из ROM, проходит `title → menu → select →
  briefing → level` для каждого дома и 9 миссий до `finale`: детерминированный
  автоигрок строит `Refinery` и `launcher`, фокусирует самую опасную вражескую
  единицу (`damage/reloadTicks`), обороняет базу радиусом 16 клеток (в квотах —
  добивает вражеские юниты), затем атакует считаемые вражеские здания; при
  `repeatMaxWaves = 1` и указанных параметрах все три дома (atreides, ordos,
  harkonnen) доходят до финала за ~140 тыс. кадров суммарно (`tests/dune-campaign.test.ts`,
  `skipIf` без ROM). Это закрывает TD-148 (ранее — блокер перенесённого результата 18).

## Ограничения

- `OpenLogicCampaign` подключён к браузерному `main.ts` при наличии
  `pack.gameModel`; `OpenLogicSession` сам по себе остаётся эталонной читаемой
  реализацией для сверки и регрессии (17.6 — `knowledge/studio-logic.md`) и
  используется кампанией, `verifyOpenLogicScenario`, `runOpenLogicScenario`,
  `runStudioLogicRegression` и сценариями `dune-mission1-*`. Диспетчер функций
  `native/open/override` и политика публикуемой сборки — `knowledge/function-dispatch.md`.
- Кадровая сверка оракулом сравнивает кадры встроенного эмулятора ROM с оракулом
  (как в screen-flow 16.1), а не пиксели отрисовки новой логики; состояние новой
  логики проверяется по checkpoint-ожиданиям.
- Dune-модель с 20.3 содержит реальные `placements`/`spawns`/`resources`/условия
  победы и проходит все 27 миссий трёх домов до финала в детерминированном локальном
  прогоне (`tests/dune-campaign.test.ts`); браузерный E2E 18.2 по-прежнему проверяет
  кампанию на синтетической модели без ROM/точного ядра. `produces`/`storage` в
  Dune-модели не извлечены — работает fallback «любое живое здание игрока может
  производить любой тип (включая не-строительные юниты)», а доход задан только у
  `Refinery` через конфиг; `repeatMaxWaves = 1` ограничивает волны `+`, бит `0x10`
  флагов и таймаут не моделируются. Дом Sandworm (`house 3`) — `neutral` и не
  участвует в условиях победы/поражения.
- Прогресс кампании живёт в памяти сессии и в `remake-save-state` (save/load через
  `__remakeDebug`/API); автосохранение в `localStorage` и UI-меню сейвов — вне
  шага 18.1. Режим кампании не привязывает SDK-хуки к `GameRuntime` (хуки
  остаются в generic-режиме без модели; TD-149). `?demo=1` кампании идёт по
  достижимым целям модели (реальные миссии Dune 1–9 достижимы, см. локальный прогон).
- Боевая модель упрощённая: нет снарядов/траекторий/сплэша/брони по типам урона,
  `attackRange` трактуется в клетках, `reloadTicks` — в кадрах 60 Гц; `collectedResources`
  пополняется скриптами `collectResource` (добыча спайса юнитами не моделируется;
  экономика — старт + пассивный доход + постройка). Пути ограничены 8192 расширениями;
  лимит симуляции — 256 сущностей.
- `delayMs` записей спавна и ручные триггеры в `step` не обрабатываются (ручные —
  через `triggerSpawn`/`triggerScript`); `spawnWaves`/накопления спавнов
  восстанавливаются только из полного `openLogicSessionStateSchema` дохода/скриптов
  (состояние сессии), а не из частичного `OpenLogicState`. Скрипты миссий —
  декларативные (без ветвлений/циклов), только действия из `game-model`;
  извлечённые Dune-скрипты (`.EMC`/`SCEN*.INI`) в `game-model` пока не транслируются
  (17.2 сохраняет их как исходные файлы с evidence).
- Ввод по фронту нажатия; автоповтор при удержании и игровые тайминги анимаций/боя —
  вне 17.3–17.4. `missionTimeMs` фиксированный шаг 1/60 с (`Math.round`), не привязан
  к реальному времени оракула.
