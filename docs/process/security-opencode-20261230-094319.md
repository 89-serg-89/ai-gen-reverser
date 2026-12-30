# Security-аудит шага 17.2 — повторная проверка исправлений P2

## Вердикт

P0/P1 не обнаружено. Исправления P2-1, P2-3, P2-4 подтверждены по коду;
P2-2 корректно вынесен в реестр (`TD-140`). Новых уязвимостей/регрессий в
правках не выявлено. Точечный прогон `npm test -- tests/game-model-extraction.test.ts` —
7/7 passed (включая Dune-кейс). Остаются только заметки по тестовому покрытию
(не блокируют).

## Область проверки

- Шаг 17.2 ROADMAP, диапазон `e97fad7..рабочее дерево`.
- Проверялись только исправления после отчёта
  `docs/process/security-opencode-20261230-094132.md`:
  - `services/extractor/src/core/game-model-extract.ts` (P2-1, P2-4, P2-3 default formula);
  - `packages/contracts/src/game-model-extraction.ts` (P2-3 бюджеты);
  - `tests/game-model-extraction.test.ts` (тесты бюджетов);
  - `docs/tech-debt.md` (`TD-140`, закрытие `TD-136`, `TD-139`).
- Гейты: таблица `reviewer` не передавалась; полный набор не перезапускался.
  Выполнено: `npm test -- tests/game-model-extraction.test.ts` (7/7). Зависимости
  не менялись — `npm audit` не требовался.

## Подтверждение исправлений

### P2-1 — прототипные lookup'ы ROM-ключей: исправлено
- Добавлен `getOwn(record, key)` (`game-model-extract.ts:112-115`) на
  `Object.hasOwn`; использован в `computeTraceRanges` (`:244`), `extractRomFiles`
  (`:570`) и `extractEntities` (`:830`).
- Проверено: других обращений `fileEnds[...]`/`overrides[...]` с ключами из ROM
  не осталось; остальные доступы к `record[...]` по ROM-данным (`numberOf`,
  `textByRole`, `combatRows`) идут по литералам/`Map` или по ключам, отфильтрованным
  схемой (`identifierSchema` исключает `__proto__`/ведущий `_`); записи в
  `units/buildings/missions/cost/resources` создают собственные свойства, не
  поллюшат прототип. Находка закрыта.

### P2-3 — общие бюджеты: исправлено
- `dataMapOptionsSchema.superRefine` (`game-model-extraction.ts:110-129`):
  при объектном `fuzz` суммарные `iterations * maxStepsPerRun` ≤ 100 000 000 и
  `iterations * maxMemoryRecords` ≤ 2 000 000. Дефолты в проверке
  (`2` / `120_000` / `20_000`) совпадают с `DEFAULT_DATA_MAP_*` в
  `services/extractor/src/core/data-map.ts:35-46`; `fuzz: true` ограничен
  штатными `normalizeFuzz`-лимитами data-map.
- `gameModelExtractionConfigSchema.superRefine` (`:437-469`): суммарные шаги
  сценариев (с тем же дефолтом, что в `collectTraceData:308`) ≤ 200 000 000 и
  суммарные записи трассы ≤ 4 000 000; `maxSteps`/`maxMemoryRecords`/`frames`
  по-элементно по-прежнему ограничены.
- Схема применяется в `extractGameModel` через `parseGameModelExtractionConfig`,
  т.е. бюджет действует для CLI и прямых вызовов API. Dune-конфиг (1 сценарий,
  120 кадров, 500k записей) в бюджеты укладывается.
- Тесты: `scenarioBudget` (16 × 500M → ошибка) и `fuzzBudget` (32 × 5M → ошибка)
  в `tests/game-model-extraction.test.ts:247-257`. Находка закрыта (остаточная
  заметка — см. ниже, не блокирует).

### P2-4 — INI-строки/ключи/значения: исправлено
- `parseIniSection` (`game-model-extract.ts:656-678`): строки с байтами вне
  `0x20..0x7E` пропускаются целиком (`/^[\x20-\x7E]*$/`; `\r` в CRLF срезается
  до проверки); `key` ограничен ≤ 128, `rawValue` — ≤ 256 (усечение).
  Управляющие/ESC-последовательности из ROM больше не попадают ни в
  `warnings`, ни в ключи/значения отчёта. Находка закрыта.

### P2-2 — path-guard у публичного API: вынесено в реестр
- `docs/tech-debt.md`: добавлен `TD-140` (hardening, ссылка на
  `security-094132` P2-2), как `TD-134`/`TD-132`; CLI по-прежнему передаёт путь
  через `resolveExtractedOutputPath`. Приемлемо.

## Остаточные заметки (не блокируют, новых уязвимостей нет)

- **Тестовое покрытие P2-1/P2-4:** негативные тесты на ROM-файл/ключ INI
  `__proto__`/`constructor` и на ESC-байт в INI-строке не добавлены (в
  `tests/game-model-extraction.test.ts` по-прежнему 7 тестов). Fix проверен
  чтением кода; рекомендуется добавить кейсы при следующем касании теста
  (расширение `TD-139`/новый пункт, на усмотрение main-агента).
- **Раздельные бюджеты:** лимит шагов сценариев (200M) и `data-map.fuzz`
  (100M) считаются независимо, т.е. суммарный потолок одного запуска — до 300M
  шагов; при желании можно свести в общий бюджет, но это уже не тот
  неограниченный сценарий, что был в P2-3.
- **Поведенческий нюанс:** строки INI с табуляцией/не-ASCII теперь молча
  пропускаются, а значения длиннее 256 — усекаются без warning (на безопасность
  не влияет; расхождение с документацией при желании отметить в
  `knowledge/game-model-extraction.md`).
