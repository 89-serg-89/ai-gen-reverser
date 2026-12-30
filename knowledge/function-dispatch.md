# Диспетчер функций native/open/override (этап 17.5)

Карта функций `BasePack.markup.functions` описывает реализации `native` (точное ядро),
`open` (читаемая открытая логика) и `override` (правка проекта поверх базовой функции).
Этап 17.5 добавляет чистую политику диспетчера (`function-dispatch` v1) и браузерный
runtime-диспетчер: точное ядро (`native`) — **локальный оракул**, а в публикуемой
`remake-project`-сборке все игровые функции обязаны быть `open` (override допустим
только поверх open-функции).

## Контракт `function-dispatch` v1

`packages/contracts/src/function-dispatch.ts` (браузерно-безопасен, только zod):

- `FUNCTION_DISPATCH_FORMAT = "function-dispatch"`, `schemaVersion: 1`;
- `FUNCTION_DISPATCH_MODES = ["local-oracle", "published-remake"]`;
- `resolveFunctionDispatchPlan(basePack | unknown, { mode?, overrides? })`:
  - читает `BasePack` (`parseBasePack`), функции `markup.functions`, открытую логику
    `openLogic.functions[]`, точное ядро `core.functions[]` и переданные `overrides`
    (по умолчанию `base.remake.overrides`, из Builder — overrides итогового `RemakePack`);
  - сортирует записи детерминированно по адресу (числовая hex-сортировка), затем по `id`;
  - `requestedImplementation` — реализация в `markup.functions`, `implementation` —
    итоговая (override из проекта перекрывает базовую реализацию);
  - для `open` нужна запись `openLogic.functions[]` с `asset` и `openLogicId`;
  - для `native` нужна функция в `core.functions[]` и артефакт `core.artifact`/`core.functions[].artifact`;
  - базовая реализация `override` без совпавшей записи `overrides` — нарушение (в обоих режимах);
  - `unresolved`, `open` без `openLogic`-записи и `native` без точного ядра — нарушения (`violations[]`);
  - **`local-oracle`**: `native` разрешён (точное ядро = локальный оракул), `open`/`override` — свои;
  - **`published-remake`**: `native`, `unresolved` и базовый `override` без записи запрещены (ошибка
    «native exact-core is local-only ... must be open»), `override` допустим только поверх
    `requestedImplementation: "open"` (override поверх native запрещён);
  - `coreArtifact` в записи заполняется только реальным `core.functions[].artifact`/`core.artifact`
    (без синтетического пути);
  - возвращает валидированный `FunctionDispatchPlan`: `mode`, `ok`, `entries[]`
    (`id/key/name/address/endAddress/requestedImplementation/implementation/openLogicId/
    openLogicAsset/coreImplementation/coreArtifact/overrideId/asset`), `summary`
    (`total/native/open/override/unresolved`, сверяется с `entries`), `violations[]` (≤512 символов).
- `validateFunctionDispatchPlan(input)`/`FunctionDispatchValidationError` проверяют сводку,
  `ok === (violations.length === 0)`, `.strict()`-поля и инварианты `ok`-плана: `open` требует
  `openLogicId/openLogicAsset`, `override` — `overrideId/asset` (в `published-remake` только
  поверх `requestedImplementation: "open"`), `native` — `coreArtifact` и только в `local-oracle`,
  `unresolved` в `ok`-плане запрещён. Без явного `mode` `resolveFunctionDispatchPlan`
  работает fail-closed в `published-remake`.
- Дескриптор `function-dispatch` добавлен в `CONTRACT_DESCRIPTORS`.

## Сборка (`buildRemakeWeb`)

`services/builder/src/remake-build.ts` строит план по `exported.basePack` и `pack.overrides`:

- `publication: "remake-project"` → режим `published-remake`; любое нарушение политики
  отклоняет сборку ошибкой `Function dispatch violation: ...` (сначала срабатывают
  ограничения правового контура: native-сцена/exact-core в публикацию не входят);
- `local-build`/`own-rom-build` → режим `local-oracle`; нарушения (например, unresolved
  функция) попадают в `warnings[]` как `Function dispatch: ...`, `native` разрешён;
- в `build.json` добавлена секция `functionDispatch { mode, ok, summary, violations }`.

## Runtime-диспетчер

`packages/runtime/src/remake/function-dispatcher.ts` (браузерно-безопасен):

- `createFunctionDispatcher(plan, { handlers, nativeProvider? })` → `GameFunctionDispatcher`;
  конструктор валидирует план и отклоняет невалидный (`plan.ok === false`) ошибкой
  `FunctionDispatchError`;
- `mode`, `entries`, `resolve(functionId)` — доступ к плану;
- `invoke(functionId, ...args)`:
  - `open` → обработчик из `handlers.open[functionId]` или `handlers.open[openLogicId]`;
  - `override` → `handlers.override[overrideId]`/`[functionId]`;
  - `native` → `handlers.native[functionId]` или `nativeProvider.invoke(functionId, args)`,
    только в режиме `local-oracle` (в `published-remake` — ошибка);
  - неизвестная функция/отсутствующий обработчик/`unresolved` — `FunctionDispatchError`.

## Тесты и ограничения

- `tests/function-dispatch.test.ts`: план `local-oracle`/`published-remake`, override
  поверх native/open, override по name/address (числовое сравнение адреса), нарушения
  (unresolved/native без core, базовый `override` без записи), валидация сводки/`ok` и
  инвариантов `ok`-плана по режимам (fail-closed default `published-remake`),
  runtime-диспетчер (open/override/native/provider/ошибки, published override invoke),
  интеграция `buildRemakeWeb` (`local-build` с native-функциями проходит и пишет
  `functionDispatch`, `remake-project` с native-функциями отклоняется).
- Точное ядро остаётся локальным оракулом: в публикуемую `remake`-сборку `native`-функции
  не встраиваются и в `published-remake` запрещены; перевод функций Dune в `open` —
  предмет следующих шагов (17.6/18), пока Dune-сборка с native-функциями публикуема
  только как `own-rom-build` при наличии exact-core или после перевода функций в `open`.
- `override` в плане — это замена реализации проекта (13.3/17.6); для публикуемой
  remake-сборки базовая функция обязана быть `open`.
