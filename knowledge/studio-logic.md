# Правка логики в Studio и регрессия «до/после» (этап 17.6)

Структурированная правка открытой логики без ручного редактирования
сгенерированного кода: Studio предлагает формы для игровой модели, сохраняет
изменения в слоях `patches`/`overrides` и проверяет результат регрессионным
прогоном сценариев `open-logic` «до/после». Контракт/движок открытой логики —
[open-logic.md](open-logic.md), слои Project — [patches-rebase.md](patches-rebase.md),
[overrides.md](overrides.md).

## Сценарии `open-logic` в Base Pack

`exportRemakePack` читает `remake.openLogic` из `workspace/games-configs/<game>.json`
(`validateOpenLogicConfig`), при ошибке пишет warning и пропускает секцию; валидные
сценарии попадают в `BasePack.openLogic.scenarios[]` (`basePackOpenLogicSchema`,
≤ `OPEN_LOGIC_MAX_SCENARIOS`, по умолчанию `[]` — старые базы валидны).
`buildBasePackFromRemakePack(..., { openLogicScenarios })` доступен и для
синтетических фикстур. Сценарии — часть неизменяемой базы и её `contentHash`,
поэтому Studio и регрессия не читают `games-configs` и не зависят от ROM.

## `StudioEdit`: структурированные правки логики

Новые типы `studioEditSchema` (`services/studio/src/studio-edit.ts`), все без
произвольного кода/путей:

| Тип | Что меняет в `game_model.json` | Слой |
| --- | --- | --- |
| `logic-mission-variable` | `missions.<id>.variables.<name>` (число; `null` удаляет) | `patches` |
| `logic-objective-amount` | `amount` условия `resourceAtLeast`/`resourceCollected` у цели | `patches` |
| `logic-condition-number` | числовое поле первого условия `victory`/`defeat` указанного вида (`ms`/`amount`/`count`/`atLeast`/`value`) | `patches` |
| `logic-resource` | `resources.<id>.initial`/`max` (`null` удаляет `max`) | `patches` |
| `logic-type-stat` | `hp`/`speed`/`attackRange`/`buildTimeMs`/`damage`/`armor`/`reloadTicks`/`cost.<resource>`/`incomePerSecond.<resource>`/`storage.<resource>` юнита или здания | `patches` |
| `logic-script-value` | `value`/`amount`/`text` действия скрипта, `trigger.atMs`, `repeat.everyMs`/`maxRuns` | `patches` |
| `logic-override-set` | добавляет/заменяет `override.code` открытой функции (`targetId`, найденная в `openLogic`/`markup`) | `overrides` |
| `logic-override-remove` | удаляет change замены из слоя `overrides` (нет замены — ошибка) | `overrides` |

Правки модели:

- загружают текущий `game_model.json` из preview-байтов (накопление предыдущих
  правок) и чистые байты Base Pack (`baseAssets`), применяют изменение, проверяют
  `validateGameModel` (лимиты/перекрёстные ссылки схемы) и строят unified diff
  `createUnifiedDiff(baseText, nextText)` (`packages/contracts/src/project-patches.ts`);
- сохраняют **один** `ProjectPatchChange` с `format: "diff"` на ассет игровой
  модели (`targetId` — стабильный ID ассета) в слое `layer:studio-logic-patch`;
  повторная правка пересобирает diff от чистой базы, поэтому несколько правок
  строго применяются в Builder (`assembleRemakePack`) и в preview;
- `logic-override-*` пишут слой `layer:studio-logic-override` (remove удаляет
  change замены только из этого Studio-слоя, чужие `overrides`-слои не трогает;
  пустой слой снимается); `code` проверяется на экспорт
  функции с именем цели (`patchExportsFunction`), контракт берётся из
  `markup.functions[].contract` или выводится из исходника базы
  (`inferFunctionContractFromSource`), затем нормализуется `functionContractSchema`;
- возврат значения к базе/удаление добавленной Studio переменной даёт пустой
  diff и откатывает change из `layer:studio-logic-patch` (пустой слой
  снимается), а не ошибку — `project.json` не нужно править руками;
- dry-run `applyStudioEdit` проецирует проект на **чистые** `baseAssets` (если
  переданы) и для правок модели (`area: "logic"`, слой `patches`) дополнительно
  валидирует игровую модель из preview — битая модель отклоняется
  `StudioEditError` до сохранения `project.json`; правки других слоёв
  по-прежнему проходят при невалидной модели базы (как раньше).

`applyStudioProjectPreview` теперь применяет и слой `overrides`: заменяет байты
TS-ассета (только при `code`, с проверкой экспорта функции), обновляет метаданные
ассета и `pack.overrides`; `remove` возвращает базовый ассет (в т. ч. после
переименования слоем `assets`). Порядок слоёв — канонический (`assets → data →
bindings → hooks → overrides → patches → new`); `preview` предупреждает только о
неподдерживаемых `hooks`/`new`.

## UI Studio

Панель `#panel-logic` (`services/studio/src/studio-render.ts`, клиент
`studio-client-source.ts`) содержит:

- список сценариев `open-logic` из Base Pack;
- форму запуска регрессии (все сценарии или один);
- по каждой миссии — формы переменных, целей `amount`, числовых условий
  `victory`/`defeat`, скриптов (`atMs`, `everyMs`, `maxRuns`, `value`/`amount`/`text`);
- ресурсы (`initial`/`max`), юниты/здания (`hp`, `speed`, `attackRange`, `damage`,
  `armor`, `reloadTicks`, `buildTimeMs`, `cost`), открытые функции с формой
  `override` (textarea) и удалением override;
- результат регрессии (статусы сценариев, изменённые checkpoint, пути и значения
  изменений, mismatches) — обновляется после сохранения логики и по кнопке.

Снимок `StudioWorkspaceSnapshot` расширен секцией `logic`: `modelAsset`,
`scenarios`, `missions` (переменные/цели/условия/скрипты), `resources`, `units`,
`buildings`, `openFunctions`, `overrides`. Всё экранируется `escapeHtml`;
клиент строит DOM через `textContent`/`createElement` без `eval`/inline.

## Регрессия «до/после»

`services/studio/src/logic-regression.ts`:

- `runStudioLogicRegression({ base, baseAssets, before?, after?, scenarioIds? })`
  проецирует `before` и `after` (Project или `null` — чистая база) на Base Pack,
  берёт модели из preview-ассетов и прогоняет выбранные сценарии
  `runOpenLogicScenario` (без оракула/ROM);
- отчёт `open-logic-regression` v1 (`STUDIO_LOGIC_REGRESSION_FORMAT`, schemaVersion 1):
  `ok` (все сценарии `after` прошли), `regressions`, `changed`, `scenarios[]` с
  `status: unchanged | changed | regression | fixed | error`, `beforePassed`,
  `afterPassed`, `changed`, `warnings`, `error?`; по checkpoint — `beforeDigest`/
  `afterDigest` (SHA-256 канонического состояния), `changed`, `changes[]`
  (`path`, `before?`, `after?`, ≤64, значения усечены до 160 символов),
  `afterMismatches[]`;
- `regression` — сценарий проходил до правки и перестал после; `fixed` — наоборот;
  `changed` — оба проходят/падают, но состояние checkpoint изменилось; `error` —
  ошибка preview/валидации/прогона; неизвестный `scenarioIds` / невалидный id —
  `StudioLogicRegressionError`; без сценариев в базе — пустой `ok: true` с warning;
- `POST /studio/<game>/api/logic-regression` (`{ scenarioIds?: string[] }`, ≤16,
  только POST, same-origin/JSON-проверки, неизвестные ключи тела → 400): до =
  чистая база, после = текущий Project; ответ `{ ok: true, report }`; ошибки id —
  400, невалидный `project.json` — 409; суммарный бюджет кадров на прогон —
  `STUDIO_LOGIC_REGRESSION_MAX_TOTAL_FRAMES = 200_000` и считается как `2 × сумма
  frames` (before + after; то есть до 100 000 кадров сценариев на запуск,
  превышение — `StudioLogicRegressionError`/400; в ответе `/api/edit` —
  `logicRegressionError`);
- `POST /studio/<game>/api/edit` для правок слоёв `patches`/`overrides`
  дополнительно возвращает `logicRegression` для перехода «прежний Project →
  новый Project» (обычные правки палитр/текстов и т. п. регрессию не запускают).

`scripts/mcp-browser.mjs` держит zod-схему `studioEditSchema` синхронной с
Studio (`tests/boundaries.test.ts`); новые типы добавлены в оба места.

## Dune: первая миссия от меню до победы/поражения

В `workspace/games-configs/dune.json` (`remake.openLogic`) добавлены сценарии
`dune-mission1-victory` (4200 кадров) и `dune-mission1-defeat` (5210 кадров):
старт в `menu`, реальные события `start → select → c → briefing → c → level`,
сценарные сущности из таблиц Dune (`const_yard`, `infantry`, для поражения —
`raider_trike` с `faction: "enemy"` и `infantry` с `hp: 1`), `rules: "auto"` и
реальная миссия `atreides_mission1` из извлечённой модели. Победа — цель
`resourceAtLeast credits 1000` при `initialState.resources.credits=1000`;
поражение — гибель игрока (`entityDefeated`). Оба сценария проходят без оракула
(`tests/studio-logic.test.ts`, при наличии локальной модели) и закрепляют
прохождение первой миссии Dune от меню до победы/поражения на открытой логике.

## Ограничения

- Правки логики — это изменения `game_model.json` (данные/скрипты/правила/
  характеристики) и `overrides` TS-ассетов открытых функций. С 18.1 браузерный
  `main.ts` при наличии `pack.gameModel` исполняет `OpenLogicCampaign` поверх
  `OpenLogicSession`; `patches` (данные/правила/скрипты) применяются в
  опубликованной кампании (E2E 19.1–19.2), а `overrides`/SDK-хуки в режиме
  кампании не привязаны к рантайму (TD-149); регрессия и сценарии — эталон
  открытой логики.
- `createUnifiedDiff` строит один хунк (общий префикс/суффикс + контекст); при
  правке модели большой diff может быть объёмным (лимит JSON 2 МБ, тела
  `/api/edit` 512 КБ), но JSON-формат детерминирован и проверяем.
- `logic-override-set` не исполняет TS в браузере и проверяет только экспорт
  функции/контракт; совместимость с базовым контрактом и трассами окончательно
  проверяет Builder при сборке. `logic-override-remove` удаляет change из слоя
  `overrides` (при отсутствии замены — `StudioEditError`).
- Регрессия `dune-mission1-victory` использует `initialState.resources.credits=1000`
  и не прогоняет экономику/производство; при отсутствии локальной модели Dune
  тест проверяет только структуру/переходы сценариев, а полный прогон идёт при
  наличии `workspace/extracted/dune/game-model/game_model.json`.
- Studio-diff логики строится от чистой базы; сочетание с ручным/импортированным
  `patches`-слоем на том же `game_model.json` не поддерживается (см. TD-146):
  Studio-change сохраняет и эффект чужого patch, возможен конфликт при сборке.
- Регрессия сравнивает состояния checkpoint сценария; кадры рисуются
  браузерным `main.ts` отдельно, поэтому пиксельная сверка ремейка — вне этого
  отчёта (эталонные кадры сверяет `verifyOpenLogicScenario` в dev-only Extractor).
