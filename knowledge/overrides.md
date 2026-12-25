# Слой `overrides`: замена функции по имени/адресу с контрактом (Этап 13.3)

Слой `overrides` проекта заменяет конкретную функцию игры собственной реализацией
(TS-код или ассет) с явным контрактом: входы/выходы, регистры и память. Сборка
проверяет совместимость с базовой функцией и наблюдения трасс, а Runtime получает
реестр действующих замен для разрешения по стабильному ID, имени или адресу.

## Контракт функции

`packages/contracts/src/function-contracts.ts` (браузерно-безопасно, zod):

```jsonc
{
  "inputs": ["mem", "input"],          // параметры/входные значения
  "outputs": ["mask"],                 // возвращаемые значения/выходы
  "registers": {
    "inputs": ["a0"],                  // читаемые регистры
    "outputs": ["d0"],                 // изменяемые/выходные регистры
    "preserved": ["a1"]                // регистры, которые нельзя менять
  },
  "memory": {
    "reads": [{ "address": "0xA10003", "size": 1, "access": "read" }],
    "writes": [{ "address": "0xFF0000", "size": 2, "access": "write" }]
  },
  "preservesMemory": false,            // true — запись в память запрещена
  "signature": "readInput(mem, input)" // необязательная сигнатура
}
```

- Поля `inputs`/`outputs`/`preservesMemory` сохранены с этапа 8.3; новые поля
  `registers`/`memory` имеют defaults (`[]`), поэтому старые проекты валидны.
- Диапазон памяти: `address` (`0x...`), `size` (по умолчанию 1), `access`
  (`read`/`write`/`read-write`, по умолчанию `read-write`), необязательные `role`/`name`.
- Хелперы: `normalizeFunctionContract`, `validateFunctionContract`,
  `findExportedFunctionParams`/`inferFunctionContractFromSource` (вывод входов из
  TS-реализации), `parseSignatureContract`, `matchFunctionTarget`
  (ID/ключ/имя/адрес, включая `function:<...>`), `summarizeFunctionContract`.

## Project и Base Pack

- `project.ts`: изменение `op: "replace"` слоя `overrides`:
  `override { code | asset, signature?, contract?, traces?, name?, address?, description? }`.
  `traces` — наблюдения вызова функции для проверки контракта при сборке.
  `targetId` — стабильный ID (`function:readInput`, `function:0x000200`), либо цель
  уточняется необязательными `name`/`address`.
- `base-pack.ts`: `markup.functions[].contract?` хранит контракт базовой функции;
  `buildBasePackFromRemakePack` переносит `contract` из `markup`/`markupExtras`.
- `remake-pack.ts`: `RemakePack.overrides?` — действующие замены:

```jsonc
{
  "overrides": [{
    "id": "function:readInput",
    "targetId": "function:readInput",
    "name": "readInput",
    "address": "0x000200",
    "asset": "assets/logic/read_input.ts",
    "signature": "readInput(mem, input)",
    "contract": { "inputs": ["mem", "input"], "...": "..." }
  }]
}
```

Валидация `parseRemakePack` проверяет уникальность ID, наличие ассета, соответствие
цели/адреса функции из `logic.functions[]` и отсутствие дублей замены одной функции.

## Сборка Base + Project (`assembleRemakePack`)

1. Цель находится по `targetId`, `override.name` или `override.address` среди
   `base.markup.functions` и `pack.logic.functions` (ID/ключ/имя/адрес).
2. Контракт базы берётся из `markup.functions[].contract`, иначе выводится из
   TS-реализации открытой функции (`inferFunctionContractFromSource`).
3. Контракт override — из `override.contract`, иначе наследуется от базы. В код
   проверяется экспорт функции с именем цели и арность (если заданы `inputs`).
4. `checkFunctionContractCompatibility` проверяет:
   - все входы/выходы базы объявлены в override (лишние — предупреждения);
   - регистры базы `inputs`/`outputs`/`preserved` присутствуют в override
     (несохранение `preserved` — ошибка);
   - память: `preservesMemory: true` запрещает запись; объявленные базой
     `writes`/`reads` должны покрываться override; лишняя запись — ошибка,
     лишнее чтение — предупреждение; адреса сравниваются численно с учётом размера;
   - `signature` override совпадает с базовой/переданной.
5. Если заданы `traces`, `verifyOverrideTraces` проверяет каждое наблюдение:
   выходы/регистры/входы не выходят за контракт, preserved-регистры не изменены,
   чтения/записи памяти попадают в объявленные диапазоны (и не нарушают
   `preservesMemory: true`). Противоречие — `RemakeAssemblyError`, неполное
   покрытие контракта — предупреждения.
6. Код заменяет ассет функции (`assets/logic/...`), обновляется
   `pack.logic.functions[]`, запись добавляется в `pack.overrides[]`, а также в
   `report.overrides`. `remove` снимает действующую замену (если её нет — warning).
   База не изменяется.

## Runtime

`packages/runtime/src/remake/function-overrides.ts` — `FunctionOverrideRegistry` /
`createFunctionOverrides(overrides, { warnings })`:

- `resolve`/`getByName`/`getByAddress`/`getByTargetId`/`has`/`list` — поиск замены;
- `verifyTrace(target, samples)` — проверка трассы против контракта с запоминанием
  результата (`traceState()`);
- `summary()` — `{ count, entries[{ id, targetId, name, address, asset, contract }],
  verifiedTraces }`, `warningsList()`.
- `main.ts` строит реестр из `pack.overrides` и отдаёт
  `__remakeDebug.getOverridesState()` → `{ summary, traces, warnings }` (включая
  `?headless=1`); предупреждения пишутся в `console.warn`.

## Ограничения

- Замена — на уровне ассета TS-логики и записи `pack.overrides`; Runtime пока не
  исполняет произвольный TS override в браузерном цикле (как и открытая логика,
  TS-реализация компилируется в пайплайне проекта/сборки, а не через `eval`).
- Проверка трасс — по переданным наблюдениям (`override.traces` /
  `verifyOverrideTraces`); автоматический сбор трасс функций в браузере не входит
  в шаг (это делает выделенный dev-прогон/Studio).
- Контракт проверяется на объявленных полях; необъявленные память/регистры в
  контракте базы не ограничиваются, но трасса с ними считается несоответствующей
  пустому/частичному контракту override.
- Тесты — `tests/overrides-layer.test.ts`; эталонные контракты/трассы в Base Pack
  не коммитятся (генерируются локально).
