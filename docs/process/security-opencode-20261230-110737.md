# Повторная проверка безопасности шага 17.4 после исправления P2 (по отчёту security-opencode-20261230-110128)

## Вердикт

Блокирующих уязвимостей (P0/P1) и остаточных P2 нет. Исправления по всем четырём
замечаниям предыдущего отчёта подтверждены кодом, точечными репро-вызовами на
собранном `dist` и новыми тестами: P2-1 — `width/height` сущностей состояния
расширены до `32 768` (`footprint 32×32 × cellWidth 1024`), репро-модель больше не
бросает на `state`/`snapshot`; P2-2 — доходы/хранение/стоимость/`buildOpenHud`
читают ресурсы через `Object.hasOwn`, репро с ресурсом `constructor` возвращает
числа `2`/`5`, а `canOpenStartProduction` при отсутствии ключа даёт
`insufficient resource 'constructor'`; P2-4 — конструктор `OpenLogicSession`
валидирует `viewport` и `initialState` (`validateOpenLogicViewport`/
`validateOpenLogicInitialState`, `OpenLogicValidationError`), репро с `NaN`-
viewport и невалидным `initialState` отклонены; P2-3 перенесён в `docs/tech-debt.md`
как `TD-144` со ссылкой на прошлый отчёт. Правки не добавили ФС/сетевых/HTML/
shell/LLM-поверхностей, границы импортов и `contracts`-браузеробезопасность
сохранены, утечек путей/секретов/байтов ROM нет.

## Область проверки

- Шаг 17.4 ROADMAP, диапазон `47de4e6..рабочее дерево` (повторно проверены
  исправления после отчёта `docs/process/security-opencode-20261230-110128.md`).
- Ключевые файлы (изучены изменённые участки целиком): `packages/contracts/src/open-logic.ts`
  (`openLogicEntityStateSchema` width/height, `openLogicViewportSchema`,
  `validateOpenLogicInitialState`/`validateOpenLogicViewport`),
  `packages/runtime/src/remake/open-logic.ts` (конструктор `762-844`, `buildOpenHud`
  `609-618`), `packages/runtime/src/remake/open-logic-sim.ts` (`460-551`),
  `tests/open-logic-sim.test.ts` (новые кейсы `444-465`, `895-957`, `959+`),
  `tests/open-logic.test.ts`, `docs/tech-debt.md` (`TD-144`), `knowledge/open-logic.md`.
- Гейты: взяты из переданной таблицы после правок — `npm test` 1314 passed/19 skipped
  (107 passed/1 skipped файлов), `typecheck`/`build`/`check:boundaries` — зелёные
  (14/14). Точечно перепроверено: `npx vitest run tests/open-logic.test.ts
  tests/open-logic-sim.test.ts tests/boundaries.test.ts` — 49 passed/2 skipped
  (3 файла), `check:boundaries` — 14/14. Полный набор не перезапускался. Репро на
  `dist`: валидная модель с `building footprint 8×8`, `cellWidth 256` → `state`/
  `entities[0].width = 2048` без исключения; ресурс `constructor` → `computeOpenPassiveIncome`
  `[['constructor', 2]]`, `computeOpenStorageBonus` `[['constructor', 5]]`,
  `canOpenStartProduction` с пустыми `resources` → `ok: true` при `cost: {}` и отказ
  при реальной стоимости; `new OpenLogicSession(model, { viewport: { width: NaN,
  height: 8 } })` и `{ initialState: { entities: [{ type, x: 1 }] } }` → оба
  `OpenLogicValidationError`. Зависимости/лок-файлы не менялись — `npm audit` не
  требовался.

## Подтверждение исправлений

### P2-1 (исправлено) — размеры зданий в схеме состояния
- `packages/contracts/src/open-logic.ts:189-190`: `width`/`height` `max(32_768)`
  (верхняя граница `32 footprint × 1024 cellWidth`).
- `packages/runtime/src/remake/open-logic.ts:569-570,892-893,1184-1185,1303-1304`:
  генерация размеров здания = `footprint × cellWidth/cellHeight` ≤ 32 768.
- Тест `tests/open-logic-sim.test.ts:910-957` (карта 32×32, `cellWidth 1024`,
  `footprint 32×32`): `session.state.entities[0].width/height === 32_768`,
  `session.snapshot()` не бросает. Репро на `dist` подтверждает отсутствие
  `OpenLogicValidationError` для ранее падавшего входа.

### P2-2 (исправлено) — спец-ключи `constructor`/`toString` в ресурсных lookup'ах
- `packages/runtime/src/remake/open-logic-sim.ts:472` (`computeOpenPassiveIncome`),
  `:492` (`computeOpenStorageBonus`), `:544` (`canOpenStartProduction`) — чтение
  через `Object.hasOwn(..., resource) ? ... : 0` до инкремента/сравнения.
- `packages/runtime/src/remake/open-logic.ts:612-616` (`buildOpenHud`) — значение
  ресурса читается через `Object.hasOwn(selection.resources, id)`.
- Тест `tests/open-logic-sim.test.ts:444-465`: модельный ресурс `constructor`,
  `incomePerSecond`/`storage`/`cost` с этим ключом — возвращаются числовые
  `{ constructor: 2 }`/`{ constructor: 10 }`, стоимость проверяется; репро на `dist`
  подтвердило числа вместо строки `'function Object() ...'`. `__proto__`-ключи
  по-прежнему отсекаются `identifierSchema` (`^[A-Za-z0-9]...`), поллюшена нет;
  `setup`/`accrueOpenIncome` уже использовали `Object.hasOwn`.

### P2-4 (исправлено) — валидация `options` в конструкторе `OpenLogicSession`
- `packages/contracts/src/open-logic.ts:415-421,620-630`: `openLogicViewportSchema`
  (`width/height` int 8..1024, `.strict()`), `validateOpenLogicInitialState`
  (строгая схема `initialState`, ≤256 сущностей/≤256 production, `OpenLogicValidationError`),
  `validateOpenLogicViewport`.
- `packages/runtime/src/remake/open-logic.ts:764-768`: конструктор валидирует
  `options.viewport ?? DEFAULT_VIEWPORT` и `options.initialState` до любых
  вычислений/построения состояния.
- Тест `tests/open-logic-sim.test.ts:895-909`: прямой вызов с `viewport {4,4}` и
  `initialState` с одновременно `x/y` и `cell` бросает `OpenLogicValidationError`;
  репро на `dist` с `NaN`-viewport подтверждает отказ.

### P2-3 (перенесено в реестр) — агрегатный бюджет нагрузки
- `docs/tech-debt.md` добавлен `TD-144` (hardening, `open-logic.ts`/`open-logic-sim.ts`):
  `findOpenPlacementCell` O(клетки×площадь) и повторные вызовы для ожидающей
  очереди/волн, Dijkstra до 8192 расширений, память `pathCache`, отсутствие общего
  счётчика шагов/времени на сценарий; условие активации — недоверенные сценарии/
  модели в продуктовом потребителе или рост лимитов; ссылка на прошлый отчёт
  `security-110128` P2-3. Запись корректна, дублей `TD-141` (эмулятор/оракул) нет.

## Находки P0/P1/P2

### P0/P1

Нет.

### P2

Нет новых. Единственное остаточное замечание по зоне — `TD-144` (осознанно
отложено, зафиксировано в реестре; к продукту `OpenLogicSession` не подключён).

## Проверенный чек-лист (по изменённым участкам)

- **Пути и ФС:** правки не добавляют `fs`/`path`/работы с файлами; новые функции
  валидации принимают объекты и не содержат путей; `verifyOpenLogicScenario` не
  менялся; тест читает фиксированный `workspace/...` как и раньше. Не применимо/
  без изменений.
- **Инъекции команд:** `exec`/`execFile`/shell в диффе нет; не применимо.
- **Веб/Studio/XSS/CSP:** HTTP/HTML/DOM не затрагиваются; `buildOpenHud` по-прежнему
  чистит строки `truncate` и ограничивает длины; `Object.hasOwn` в значении ресурса
  не меняет экранирование (рендера нет). Не применимо/без изменений.
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm` нет; `contracts`
  open-logic — только `zod`, runtime — `contracts`/`input`/`open-logic-sim`;
  `check:boundaries` 14/14.
- **Валидация и DoS:** новые экспортируемые валидаторы используют `.strict()`-схемы
  с теми же лимитами (`viewport 8..1024`, `entities ≤256`, `production ≤256`,
  `missionTimeMs` — неотрицательный int, ресурсы ≤128, координаты `finite` ≤1e6);
  `OpenLogicSession` больше не принимает невалидные `options` в обход схем;
  `width/height ≤ 32 768` согласовано с `game-model`; `Object.hasOwn` исключает
  наследуемые значения прототипа для `constructor`/`toString`; `NaN`/`Infinity`
  отклоняются схемой/`finite`; ReDoS-регулярок не добавлено; агрегатная DoS-нагрузка
  — `TD-144`.
- **LLM-границы:** не применимо — LLM не участвует, вывод детерминирован.
- **Сеть, Docker, зависимости:** новых зависимостей/сетевых вызовов/изменений
  Docker нет; оракул остаётся dev-only.
- **Утечки и юридический периметр:** в диффе нет ROM/ассет-байтов,
  `workspace/extracted/`, golden-байтов, секретов и абсолютных путей; ошибки
  валидаторов содержат только пути zod-полей (`entities.N.width` и т.п.).

## Пробелы тестов безопасности

- Для `TD-144` стресс/бюджетных тестов по-прежнему нет (осознанно отложено записью
  в реестре).
- `validateOpenLogicInitialState`/`validateOpenLogicViewport`: в `tests/open-logic-sim.test.ts`
  покрыты негативные кейсы (`viewport {4,4}`, конфликт `x/y + cell`); точечно не
  покрыты `__proto__`/лишние поля в `viewport` и `initialState.resources` (схемой
  обеспечено, проверено вручную на zod для `record`/`.strict()` в прошлом отчёте;
  можно добавить один параметризованный негативный тест при следующем касании).
- Репро `constructor` покрывает доход/хранение/стоимость; `buildOpenHud` со
  спец-ключом ресурса проверен кодом (`Object.hasOwn`), отдельного теста HUD на
  `constructor` в `tests/open-logic*.test.ts` нет — не блокирует, схема/код
  однозначны.
