# Открытые функции 17.3: поток меню/миссий, ввод/выделение, камера/карта, HUD

Читаемые открытые функции поверх `game-model` (без ветвлений по id игры) и скриптовые
сценарии сверки с эталоном по кадрам/состоянию. Контракт —
`packages/contracts/src/open-logic.ts` (браузерно-безопасен, только zod), реализация —
`packages/runtime/src/remake/open-logic.ts`, сверка с оракулом —
`services/extractor/src/oracle/open-logic-verify.ts`. Документ дополняет
[game-model.md](game-model.md) и [game-model-extraction.md](game-model-extraction.md).

## Открытые функции

`OPEN_LOGIC_FUNCTIONS` — каталог из 8 функций по четырём подсистемам
(`menu-flow`, `input-selection`, `camera-map`, `hud`):

- **Поток меню/миссий (`menu-flow`).** `listOpenMissionGroups(model)` группирует миссии
  по дому/префиксу id (`<house>_mission<N>`, иначе `default`) и метке из имени
  (`House Atreides: Mission 1` → `House Atreides`). `resolveOpenMissionSelection(model,
  optionIndex, missionIndex)` детерминированно выбирает дом и миссию с заворачиванием
  индексов. `OpenLogicSession.step(inputMask)` ведёт автомат
  `title → menu → select → briefing → level ⇄ pause → victory/defeat`:
  подтверждение — `A`/`Start`/`C` (Dune использует `C`), отмена — `B`; в `select`
  `left/right` меняют дом, `up/down` — миссию внутри дома; на `level` `Start` — пауза;
  кнопки срабатывают по фронту нажатия (`mask & ~prevMask`), удержание не повторяет
  переход. `finishMission(outcome)` завершает миссию (правила победы/поражения — 17.5).
- **Ввод и выделение (`input-selection`).** Курсор — клетка карты в пиксельных
  координатах (`cursor.x/y = cell * cellWidth/Height`), `moveOpenCursor` двигает его
  на клетку и ограничивает картой, `selectOpenEntityAt` выбирает живую сущность под
  курсором (приоритет игрока, затем стабильный порядок id), `cycleOpenSelection`
  переключает живых юнитов игрока по id. На `level`: `A` — выбрать под курсором,
  `B` — снять выделение, `C` — циклически переключить юнита.
- **Камера/карта (`camera-map`).** `computeOpenCamera` центрирует камеру на выбранной
  сущности, иначе на игроке (`playerUnitType` или первый игрок), иначе на курсоре, и
  ограничивает `[0, mapSize - viewport]`; при карте меньше вьюпорта — `{0,0}`.
  `resolveOpenCamera` — чистая часть без выбора цели. Вьюпорт задаётся сценарием
  (по умолчанию `320×224`).
- **HUD (`hud`).** `buildOpenHud` формирует структурированный HUD: `title`,
  `missionName`, `selectedLabel` (имя/тип + HP юнита), `resources[]` из
  `model.resources` (`value` из состояния, `max` из модели), `objectives[]` со
  статусами через `evaluateGameModelObjectives` (условия/`failCondition` из
  `game-model`), `lines[]` (миссия, ресурсы, выделение, цели, таймер/выбор); строки
  очищаются от управляющих символов и ограничены 256 символами, строк ≤64.

Состояние `OpenLogicState` (`openLogicStateSchema`) —
`phase`, `optionIndex`, `missionIndex`, `missionId`, `selectedEntityId`, `cursor`,
`camera`, `resources`, `missionTimeMs`, `hud`. Время миссии идёт только в `level`
(фиксированный шаг 1/60 с, `missionTimeMs` округляется). Сущности миссии строятся из
`placements` (`x+y`/`cell`/центр `zoneId`), размеры — из юнита или footprint здания.

## Скриптовые сценарии (`remake.openLogic`)

`GameRemakeConfig.openLogic` (`openLogicConfigSchema`, до 16 сценариев):

- сценарий `{ id, frames (1..60000), region? ("ntsc"|"pal"), viewport? {width,height},
  initialState?, events?, checkpoints (1..64) }`;
- `events[]` — `{ frame, buttons[] }` с кнопками `up/down/left/right/a/b/c/start`,
  строго по возрастанию уникальных кадров, без дублей кнопок; состояние держится до
  следующего события;
- `initialState` — `phase`, `optionIndex`, `missionIndex`, `cursor`, `selectedEntityId`,
  `missionTimeMs`, `resources`;
- `checkpoint` — `{ id?, frame, expected, checkFrame? (true), minMatchRatio? (0.99) }`,
  `expected` — частичное строгое ожидание состояния (`OpenLogicStateExpectation`:
  фазы/индексы/missionId/выделение/координаты курсора и камеры/ресурсы/часть HUD).

`runOpenLogicScenario(model, scenario)` прогоняет сценарий без эталона и возвращает
валидированный отчёт `open-logic` v1 (`openLogicReportSchema`): по каждому checkpoint
— снимок состояния, `statePassed`, `mismatches[]` (`path: expected ..., got ...`),
`frameCheck` (по умолчанию `compared: false, passed: true`); `passed` — все проверки
состояния/кадра и согласованность отчёта.

Секция `remake.openLogic` — dev/верификационная конфигурация (скриптовые сценарии
сверки), а не продуктовая настройка рантайма: она валидируется тестами и
`verifyOpenLogicScenario`, продуктовый потребитель (17.5/17.6) появится позже.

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

В `workspace/games-configs/dune.json` добавлен сценарий `dune-flow` (6000 кадров,
ввод из `remake.screens`, старт в `menu`): checkpoints `menu` (2200), `select` (2400),
`briefing` (3000), `hud` (5900) с ожиданиями состояния (`atreides_mission1`,
`optionIndex/missionIndex=0`, курсор/камера `{0,0}`, ресурс `credits=1000`, HUD-имя
миссии). Локальная сверка (`RUN_DUNE_OPEN_LOGIC=1`, ROM + оракул) даёт
`passed: true`: состояние совпадает на всех checkpoint, совпадение кадров
`menu` 0.9998, `select` 1.0, `briefing` 1.0, `hud` 0.9982 (порог 0.99).

## Ограничения (17.3)

- Функции 17.3 — высокоуровневый слой (поток, курсор/выделение, камера, HUD) поверх
  извлечённой модели; движение/приказы, бой, экономика/постройка и ИИ (17.4), скрипты
  миссий/правила победы/поражения и диспетчер `native/open/override` (17.5) ещё не
  реализованы. `finishMission` — явная точка входа для будущих правил.
- `OpenLogicSession` пока не подключён к браузерному `main.ts`/`GameRuntime` как
  замена рендера/ввода: это эталонная читаемая реализация для сверки и основа 17.4–17.5;
  `verifyOpenLogicScenario` и тесты — её потребители.
- Кадровая сверка оракулом сравнивает кадры встроенного эмулятора ROM с оракулом (как
  в screen-flow 16.1), а не пиксели отрисовки новой логики; состояние новой логики
  проверяется по checkpoint-ожиданиям.
- Извлечённая Dune-модель пока без размещений (`placements: []`), поэтому в
  `dune-flow` выделение пустое, а камера следует курсору; синтетические тесты
  покрывают выбор сущностей/игрока и камеру с размещениями.
- Ввод по фронту нажатия; автоповтор при удержании и игровые тайминги анимаций/боя —
  вне 17.3. `missionTimeMs` фиксированный шаг 1/60 с, не привязан к реальному времени
  оракула.
