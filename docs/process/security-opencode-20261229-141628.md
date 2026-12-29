# Аудит безопасности шага ROADMAP 16.0 — диагностика ремейка Dune, заведение этапов 16–20, фикс `ir-lift`

**APPROVE (P0/P1 нет).** Изменения шага — детерминированная правка `services/extractor/src/core/ir-lift.ts` в зоне владения Extractor и документация/реестры; новых поверхностей ввода-вывода нет (ROM уже является входом `liftM68kProgram`, вывода в ФС/HTML/`vm`/сеть/`execFile` правка не добавляет), ослабления валидации контракта `lifted-program` нет — наоборот, генератор приведён в соответствие с существующими проверками (`indirect` → `null` target-поля; `instructionAddress ∈ [entryAddress, endAddress)`). В диффе и новых отчётах нет байтов ROM/ассетов, секретов, абсолютных пользовательских путей и ключей; диагностический отчёт содержит только метаданные (имя/размер/SHA-256 ROM, счётчики, имена демо-ассетов, относительные workspace-пути). Есть только P2 (доковые/процессные и один hardening без достижимого вектора).

## Область проверки

- **Шаг:** ROADMAP 16.0 (диагностика ремейка Dune, заведение этапов 16–20, фиксы `lift-ir`).
- **Диапазон ревизий:** рабочее дерево (uncommitted) относительно HEAD `46d71e2` («этап 15.5»).
- **Изменённые файлы:** `ROADMAP.md`, `docs/README.md`, `docs/history.md`, `docs/tech-debt.md`, `knowledge/semantic-lift.md`, `services/extractor/src/core/ir-lift.ts` (+44/−37), `tests/lifted-program.test.ts` (+34); untracked: `docs/process/dune-remake-gap-20261229.md` (новый отчёт шага), `docs/process/audit-opencode-20261229-141338.md`, `docs/process/audit-opencode-20261229-141512.md` (отчёты аудитора, не наши правки, проверены на утечки).
- **Прочитано:** `AGENTS.md` (конвенции/инварианты), полный дифф рабочего дерева, `services/extractor/src/core/ir-lift.ts` (651–950, контекст `resolveFunction`/`displayNames`/`addAnnotation`/цикла по `fn.instructions`), `packages/contracts/src/lifted-program.ts` (схемы и валидатор `collectIssues`), `tests/lifted-program.test.ts` (новые кейсы 438–472), `knowledge/semantic-lift.md` (раздел «Вызовы»), `docs/process/dune-remake-gap-20261229.md`, оба untracked-отчёта аудитора.
- **Гейты из таблицы reviewer (не перезапускались):** `npm test` — pass (99 passed/1 skipped, 1228 passed/16 skipped); `npm run typecheck` — pass; `npm run build` — pass; `npm run check:boundaries` — pass 14/14; `npm run docs:check` — pass; `tests/lifted-program.test.ts` — 14/14. Зависимости/лок-файл не менялись → `npm audit --omit=dev` не требуется. Границы импортов не менялись → `check:boundaries` взят из таблицы.
- **Точечные проверки security:** прослежен поток данных `rom -> liftM68kProgram -> LiftedProgram` по диффу (новые ветки `inFunctionRange`, `kind`); сверка новых полей `calls` с валидатором `lifted-program` (строки 309–356: диапазон `instructionAddress`, `indirect` → все target-поля `null`); `git diff --check HEAD` (чисто); поиск секретов/абсолютных путей/ключей в изменённых и новых файлах (`C:\`, `D:\`, `/Users/`, `sk-`, `API_KEY=`, `BEGIN PRIVATE KEY`, `ghp_`, `AKIA…`) — совпадений, кроме существующей тестовой строки `OPENAI_API_KEY: ""`, нет; `git status --porcelain --ignored=matching` — `workspace/**`, `dist/`, `node_modules/` игнорируются.

## Находки

### P0

Нет.

### P1

Нет.

### P2

1. **`docs/history.md:553` — заглушка имени отчёта безопасности `docs/process/security-opencode-*.md`.** Не уязвимость, а неполнота ссылки (уже отмечена аудитором). Фикс: при закрытии шага заменить на фактическое имя `docs/process/security-opencode-20261229-141628.md`.
2. **`docs/process/dune-remake-gap-20261229.md` и оба untracked-отчёта аудитора не в индексе.** Ссылка из `ROADMAP.md:233` на диагностический отчёт будет битой в чистом checkout, если файлы не добавить в коммит. Фикс: `git add` новых файлов `docs/process/` вместе с правками шага.
3. **`services/extractor/src/core/ir-lift.ts:803-815,868-878` (hardening, без вектора) — аннотации `port`/`memory`/`data`/`branch` из CFG-блоков вне `[entryAddress, endAddress)` по-прежнему эмитятся с адресами вне диапазона функции.** Текущие схема и валидатор `lifted-program` диапазон адресов аннотаций не проверяют, контракт не нарушается; отфильтрованы только `calls`/`call`-аннотации. Если валидатор когда-либо ужесточат по аналогии с `calls`, дефект вернётся на реальном Dune. Фикс (опционально): распространить `inFunctionRange` на остальные аннотации/mentions либо явно зафиксировать в `knowledge/semantic-lift.md`, что ограничение касается только `calls`.

## Проверенный чек-лист

- **Пути и ФС:** не применимо — правка в `ir-lift.ts` не работает с ФС; новых путей/чтения/записи нет. `ROADMAP.md`/документы используют только относительные workspace-пути; абсолютных путей в диффе и новых отчётах нет (проверено grep).
- **Инъекции команд:** не применимо — `exec`/`execFile`/shell в диффе отсутствуют; `r2` не затрагивался.
- **Веб/Studio:** не применимо — серверные страницы/HTTP/HTML/CSP/Studio не менялись.
- **Исполнение недоверенного кода:** новых `eval`/`new Function`/`vm`/компиляции хуков нет. `size`, `lifted-program`-контракт не ослаблены; изменения только ужесточают соответствие генератора валидатору. Имена/описания из markup/config/code-map в TS-исходник не затрагивались диффом (существующее поведение), санитизация `slugToIdentifier` не менялась.
- **Валидация и DoS:** новых циклов/рекурсии/аллокаций по недоверенным данным нет; `inFunctionRange` — O(1) сравнение на инструкцию. Существующие лимиты схемы (`maxFunctions`, `source` ≤ 8 МБ, `calls` ≤ 10 000, строки ≤ 512/128) не изменены. Прототип-поллюшен/ReDoS/десериализация — не применимо.
- **LLM-границы:** LLM в шаге не используется; в отчёте упомянуто лишь «`OPENAI_API_KEY` не задан» (имя переменной, без значения); LLM-вывод не исполняется и не попадает в пути/HTML.
- **Сеть, Docker, зависимости:** новых зависимостей/импортов/сетевых вызовов нет; Docker/oracle-контур не менялся.
- **Утечки и юридический периметр:** в диффе нет ROM/`workspace/extracted`/`workspace/roms`/golden-байтов/ключей/абсолютных пользовательских путей. `docs/process/dune-remake-gap-20261229.md` содержит только метаданные: имя и SHA-256 ROM (допустимые метаданные, как golden), счётчики, имена функций/демо-ассетов из трекнутых `workspace/games-configs/dune.json`, относительные пути `workspace/extracted/...`. Байтов ассетов/дампов нет. Untracked-отчёты аудитора также без секретов и абсолютных путей.
- **Отчёт/лог-поля:** новые поля отчёта (`kind: "indirect"`, `targetAddress/targetId/targetName: null`, отбор `calls` по диапазону) не создают инъекционных строк; подстановка `inst.text` в аннотацию существовала ранее, текст ограничен схемой (≤512).

## Пробелы тестов безопасности

- Нет негативного теста на попытку сформировать `LiftedProgram` с `instructionAddress` вне диапазона / `indirect` с непустым `targetAddress` (валидатор проверяет, но генераторные регрессии закреплены только двумя позитивными кейсами шага). Не блокирует, поскольку контрактные инварианты проверяются `validateLiftedProgram` в существующих наборах.
- Нет теста на статический `jmp` вне диапазона (`tail`/`call` с непустым `targetAddress`, отбрасываемый фильтром) и на `jmp d16(pc)` без статической цели — из необязательных замечаний аудитора.
