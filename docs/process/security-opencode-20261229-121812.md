# Повторная проверка безопасности шага 15.3 — бюджеты на игру, версионирование контрактов и миграции

- Дата: 2026-12-29 12:18 (локальное время)
- Ревизия-база: HEAD `e8c109a` + рабочее дерево (включая untracked-файлы шага 15.3)
- Тип проверки: подтверждение исправлений по отчёту `docs/process/security-opencode-20261229-121037.md`
- Вне проверки: посторонние незакоммиченные правки `services/extractor/src/core/m68k-linked-program.ts`, `tests/m68k-linked-program.test.ts`, `knowledge/m68k-linked-program.md`.

## Вердикт

**Итоговый вердикт по безопасности шага 15.3: APPROVE — блокирующих уязвимостей (P0/P1) нет.** Все пять P2 из отчёта `security-opencode-20261229-121037.md` исправлены по коду и подтверждены: добавлен общий бюджет читаемых JSON (128 МиБ) и лимит 200k записей ФС в скане; управляющие символы запрещены в `path`/`contractId`/`format` отчёта миграций (отчёт валидируется до печати, при нарушении — fail-closed с санитизированным сообщением); лимит чтения журнала `game-usage` в CLI поднят до 64 МиБ при конфиге 16 МиБ; lookup валидаторов переведён на `Object.hasOwn`; temp-файлы пишутся с `flag: "wx"`, в `writeMigratedJson` перед `rename` повторно проверяются `realpath` цели и родителя. Остаточные теоретические риски (TOCTOU локального злоумышленника, хранение до 128 МиБ текстов до обработки, отсутствие негативных тестов на эти фиксы) осознанно зафиксированы в `docs/tech-debt.md` (TD-116, TD-117), вместе с тестовым долгом шага TD-115. Новых P0/P1/P2 не выявлено.

## Проверка исправлений

| P2 (отчёт 121037) | Что проверено в коде | Итог |
| --- | --- | --- |
| P2-1: неограниченная память скана | `services/extractor/src/core/contract-migrations.ts:57` (`CONTRACT_MIGRATION_MAX_TOTAL_JSON_BYTES = 128 МиБ`), `:392,439-444` — суммарный счётчик `stat.size` всех `.json` ≤16 МиБ (включая нераспознанные), при превышении `ContractMigrationError` (fail-closed); лимит `CONTRACT_MIGRATION_MAX_ENTRIES` (200k записей ФС) сохранён. Остаток «до 128 МиБ текстов до обработки» вынесен в TD-116. | Исправлено |
| P2-2: control chars в `path`/идентификаторах | `packages/contracts/src/contract-migrations.ts:81-94` (`pathSchema` + `.regex(/^[^\u0000-\u001f\u007f]+$/)`), `:102-106,118-119` (`identifierTextSchema` для `contractId`/`format`); `warnings`/`error` — `nullableText`/`singleLineTextSchema` с тем же запретом. Отчёт валидируется в `finalizeReport` (`services/extractor/src/core/contract-migrations.ts:670,694`) до `stringify`/печати в CLI (`src/index.ts:1593-1614`); ошибка валидации не содержит значения поля, а CLI прогоняет сообщение через `sanitizeQueueMessage`. | Исправлено |
| P2-3: лимит журнала `game-usage` | `src/index.ts:1281-1282` (`GAME_BUDGETS_MAX_INPUT_BYTES = 16 МиБ`, `GAME_BUDGETS_MAX_USAGE_BYTES = 64 МиБ`), `:1324` — параметр `maxBytes` у `resolveExtractedJsonInput`; `:1406-1408` (`record`), `:1488` (`--usage` в отчёте), `:1498-1500` (журнал по умолчанию) используют 64 МиБ; `--config` остаётся 16 МиБ (`:1316`). Максимальный pretty-журнал из 100 000 записей (~27–40 МиБ) помещается. | Исправлено |
| P2-4: prototype-ключи валидаторов | `services/extractor/src/core/contract-migrations.ts:315-324` — `Object.hasOwn(CONTRACT_VALIDATORS, contractId)` в `validateContractDocument` и `hasContractDocumentValidator`; для `__proto__`/`toString`/`constructor` возвращается «нет валидатора». | Исправлено |
| P2-5: TOCTOU/атомарность записи | `services/extractor/src/core/contract-migrations.ts:363` — `flag: "wx"` для temp; `:364-373` — повторные `fs.realpath(abs)` и `fs.realpath(path.dirname(abs))` с `isInside(extractedReal/workspaceReal)` непосредственно перед `rename`. `src/index.ts:672` — `writeFileAtomic` использует `flag: "wx"`. Остаточные окна (проверка родителя в `writeFileAtomic` перед `rename`, чтение до `realpath` в скане) зафиксированы в TD-116. | Исправлено (остаток в TD-116) |

## Реестр долга и документация

- `docs/tech-debt.md:190-196` — добавлен раздел «Бюджеты и версии контрактов (15.3)» с TD-115 (дрейф реестра/пробелы тестов аудитора), TD-116 (остаточные TOCTOU, хранение до 128 МиБ JSON, `writeFileAtomic` без повторного `realpath` родителя), TD-117 (негативные тесты безопасности: общий бюджет скана, control chars в `path`/`format`/`contractId`, round-trip 100 000 записей через CLI, prototype-ключи, symlink-гонки/конфиг). Дубликатов и «потерянных» P2 нет.
- `docs/history.md` — запись этапа 15.3 обновлена итогами безопасности (128 МиБ, control chars, 64 МиБ, `Object.hasOwn`, `wx`+`realpath`, TD-115…TD-117); `knowledge/game-budgets.md`/`knowledge/contract-versions.md` и `docs/cli.md` обновлены ранее.

## Гейты и точечные проверки

- Взяты из сообщения main-агента (полный набор не перезапускался): `npm test` — 98 файлов passed, 1 skipped, 1213 tests passed, 16 skipped; `typecheck`, `build`, `docs:check`, `check:boundaries` 13/13. Таблицы reviewer в этой итерации нет — исправления проверены статически по коду; гейты main-агента приняты.
- Точечные проверки security: чтение изменённых участков `services/extractor/src/core/contract-migrations.ts` (строки 306–335, 345–494, 525–695), `packages/contracts/src/contract-migrations.ts` (75–174), `src/index.ts` (657–678, 1281–1360, 1480–1526, 1560–1619), проверка путей чтения журнала/конфига, проверка `docs/tech-debt.md`/`docs/history.md`, `git status` на отсутствие новых посторонних/секретных/workspace-файлов (как и в первом проходе — чисто; зависимости не менялись).

## Чек-лист (дельта)

- **Пути и ФС:** без изменений в path-guard; новые `wx`/повторные `realpath` усиливают запись; общий бюджет скана закрывает DoS по памяти. — **ОК.**
- **Инъекции команд / Веб / Исполнение недоверенного кода / LLM / Сеть и зависимости:** не затронуты исправлениями; новых векторов нет. — **ОК / не применимо.**
- **Валидация и DoS:** control chars отклоняются; суммарный объём JSON ограничен 128 МиБ; журнал 100 000 записей читается (64 МиБ); prototype-лукап закрыт; `Object.hasOwn` не меняет сигнатуры. — **ОК.**
- **Утечки и юридический периметр:** новых файлов данных нет; сообщение об ошибке валидации отчёта не содержит значений полей и санитизируется CLI; в отчёт/консоль control chars из имён файлов не попадают. — **ОК.**

## Остаточные наблюдения (P2/nit, не блокируют)

1. **Fail-closed на файл с control chars в имени (nuance P2-2).** Если в `workspace/extracted/` есть распознанный контрактный файл (по `format` в содержимом или по `pathHint`), в пути которого есть управляющие символы (например, каталог `dune\x1b[31m/remake/pack.json`), `finalizeReport` бросит ошибку валидации и весь `migrate-contracts` завершится кодом 1 без отчёта (без инъекции в консоль — это безопасно, но локальный отказ от обработки остальных файлов). Надёжнее в скане пропускать такие пути с warning (санитизированным) или заменять control chars в `rel` до добавления записи; можно добавить в TD-116 либо оставить как есть (требует локальной записи в `workspace/extracted/`).
2. **`steps[].description` в `stepSchema`** (`packages/contracts/src/contract-migrations.ts:111`) не имеет запрета control chars (в отличие от `nullableText`/`warningSchema`); в отчётах CLI описания шагов берутся из статического реестра `CONTRACT_MIGRATIONS` и в консоль не печатаются, на 15.3 не эксплуатируется — nit на будущее при добавлении миграций/печати шагов.
3. **Пробелы тестов безопасности** остаются в TD-117 (осознанно вынесены main-агентом); рекомендуется закрыть их при следующем изменении файлов шага или в рамках TD-115/116/117.
