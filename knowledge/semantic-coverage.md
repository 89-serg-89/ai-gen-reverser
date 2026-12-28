# Метрика «доля пересказанного кода» и рост от версии к версии (Этап 14.4)

Модули:

- `packages/contracts/src/semantic-coverage.ts` — браузерно-безопасные zod-контракты:
  - `semantic-coverage` v1: `semanticCoverageSchema`, `coverageFunctionSchema`, `coverageSubsystemSchema`, `coverageSourcesSchema`, `coverageGrowthSchema`, `coverageHistoryEntrySchema`, `parseSemanticCoverage`/`parseSemanticCoverageJson`/`validateSemanticCoverage`/`stringifySemanticCoverage`/`computeSemanticCoverageHash`, `roundCoverageShare`, `roundShareValue`, `SemanticCoverageValidationError`;
  - `semantic-retelling` v1 (входной манифест пересказа): `semanticRetellingEntrySchema`, `semanticRetellingSchema`, `SEMANTIC_RETELLING_KINDS` (`manual|generated|override`), `buildSemanticRetellingManifest`, `parseSemanticRetelling`/`parseSemanticRetellingJson`/`validateSemanticRetelling`/`stringifySemanticRetelling`/`computeSemanticRetellingHash`, `SemanticRetellingValidationError`.
- `services/extractor/src/core/semantic-coverage.ts` — движок `computeSemanticCoverage(options)`, `hasCoverageGrowth`, `SemanticCoverageError`, `DEFAULT_SEMANTIC_COVERAGE_VERSION`.

## Идея

Метрика отвечает на вопрос «какая доля кода уже пересказана семантически» (заменена/подтверждена не ROM-байтами, а пересказом или миграцией):

- **Знаменатель** — все функции и их статические инструкции из `lifted-program` v1 (связанная программа целиком).
- **Числитель** — функции, для которых есть подтверждённое свидетельство:
  - `migration` — функция входит в стадию со статусом `migrated` отчёта `subsystem-migration` v1 (14.2, сверка с точным ядром по кадрам/RAM/регистрам/тактам уже проведена); отчёт обязан совпадать с lifted по `liftedProgramHash`, ROM (`size`/`sha256`) и `game`;
  - `manual`/`generated`/`override` — запись манифеста `semantic-retelling` v1: селектор `functionId`/`entryAddress`/`name` (можно несколько — все обязаны указывать на одну функцию), `kind`, `sourceSha256` реализации, опциональные `description` и `evidence[]`.
- **Доля (`share`)** считается по инструкциям (`retoldInstructions / instructions`, округление до 6 знаков), параллельно хранятся счётчики функций и разбивка по подсистемам lifted (`share`, `complete`). `summary.complete = true` только при 100% функциях и инструкциях.
- Одна и та же функция может иметь несколько видов свидетельств (`kinds`: `migration`, `manual`, `generated`, `override` в фиксированном порядке), `evidence[]` хранит только строки-источники/хеши (без путей и байтов ROM).

## CLI

```bash
node dist/index.js semantic-coverage <rom-path> [lifted-path] \
  [--migration <path>] [--retellings <path>] [--previous <path>] \
  [--output <path>] [--id <id>] [--version <label>] [--reset-history]
```

- ROM обязателен (сверяется с `lifted.rom`; пути/байты ROM в отчёт не пишутся); `lifted-path` по умолчанию `workspace/extracted/<slug>/lifted/lifted-program.json` (как в `migrate-subsystems`). `--id` — slug игры (зеркалит `lifted.game`); при отсутствии — slug из имени ROM.
- Входы ROM/`lifted`/`--migration`/`--retellings`/`--previous` — только из `workspace/` (path-guard + symlink-проверка; относительные пути ищутся от cwd и от корня workspace). `--output` по умолчанию `workspace/extracted/<game>/analysis/semantic-coverage.json`, только внутри `workspace/extracted/`, расширение `.json`.
- `--migration` — готовый `subsystem-migration` v1 (несовпадение `liftedProgramHash`/ROM/game — ошибка); `--retellings` — `semantic-retelling` v1; неизвестная цель/дубль записи/несогласованные селекторы — ошибка.
- **Рост от версии к версии:** `--version` — метка версии (`^[A-Za-z0-9][A-Za-z0-9._+-]*$`, по умолчанию версия предыдущего отчёта или `0.1.0`). Если `--previous <path>` не задан и файл `--output` существует, он читается как предыдущий отчёт (при `--reset-history` — игнорируется; `--reset-history` и `--previous` несовместимы). Новая метка добавляет снимок в `history[]`; метка, совпадающая с последней, заменяет её (идемпотентный пересчёт); метка из середины истории — ошибка. `summary.growth` — дельта последнего снимка к предыдущему (`deltaShare`, `deltaRetoldFunctions`, `deltaRetoldInstructions`, …).
- Код возврата: 0 — отчёт записан (в т. ч. неполный охват), 1 — ошибка входа/валидации/записи. `semantic-coverage` не входит в `extract-all`: он агрегирует уже полученные отчёты (и/или манифест пересказа) и пишется в gitignored `workspace/extracted/`.

## Формат отчёта (`format: "semantic-coverage"`, `schemaVersion: 1`)

- `game?`, `version`, `rom { size, sha256 }`;
- `sources`: `lifted { hash, functions, instructions }`, `migration { hash, migratedStages, migratedFunctions } | null`, `retellings { hash, entries } | null`;
- `functions[]` (сортированы по `entryAddress`): `id`, `name`, `entryAddress`/`hexAddress`, `subsystem`, `instructionCount`, `status` (`retold|native`), `kinds[]` (канонический порядок), `evidence[]` (сортированы; у `native` пусты);
- `subsystems[]` (в порядке `LIFTED_SUBSYSTEMS`, только непустые): `subsystem`, `functions`, `retoldFunctions`, `instructions`, `retoldInstructions`, `share`, `complete`;
- `history[]`: `version`, `sources { liftedHash, migrationHash, retellingsHash }`, `functions`, `retoldFunctions`, `instructions`, `retoldInstructions`, `share`, `growth { fromVersion, deltaTotalFunctions, deltaRetoldFunctions, deltaTotalInstructions, deltaRetoldInstructions, deltaShare }` (у первого снимка `fromVersion: null` и нулевые дельты);
- `summary`: `functions`, `retoldFunctions`, `remainingFunctions`, `instructions`, `retoldInstructions`, `remainingInstructions`, `share`, `complete`, `subsystems`, `completeSubsystems`, `historyEntries`, `currentVersion`, `previousVersion`, `growth`, `warnings`;
- `warnings[]` (нет источников/манифеста, `failed`/`pending` стадии миграции), `contentHash` (SHA-256 канонического JSON без `contentHash`).

Валидатор проверяет сортировку/уникальность функций, соответствие `id` адресу, канонический порядок `kinds`, `status` ↔ `kinds`/`evidence`, агрегаты подсистем (включая `share`/`complete`), согласованность `history` (уникальные версии, дельты строго равны разности соседних снимков, последний снимок равен `summary` и `sources`), `summary` и `contentHash`.

## Формат манифеста (`format: "semantic-retelling"`, `schemaVersion: 1`)

- `game?`, `functions[]` (не менее одной записи): селектор `functionId` (`function:0xXXXXXX`) и/или `entryAddress` (чётный) и/или `name`; `kind` (`manual|generated|override`); `sourceSha256`; опциональные `description`, `evidence[]`; `contentHash`.
- Контракт проверяет формат, `functionId` ↔ `entryAddress`, дубли явных селекторов и `contentHash`; движок дополнительно разрешает селекторы по `lifted`, запрещает дубли записей на одну функцию и несогласованные селекторы.

## Dune как эталон 100%

Dune первым закрывается как эталон: когда все функции его `lifted-program` подтверждены `migrated`-стадиями и/или манифестом `semantic-retelling`, отчёт даёт `share = 1`, `summary.complete = true`, все подсистемы `complete`, а история версий показывает рост от 0% до 100%. В коде нет игровых ветвлений и захардкоженных адресов Dune: эталон достигается теми же входами, что и для любой другой игры (в синтетических тестах — манифест на все функции; локально — реальный манифест/миграция по извлечённому паку Dune, не коммитится).

## Ограничения

- Метрика измеряет **подтверждённость** пересказа по декларативным свидетельствам (migration `migrated` или манифест с `sourceSha256`), а не качество/семантику самой реализации; манифест — доверенный вход проекта, его хеш входит в историю, поэтому подмена манифеста меняет снимок версии.
- `lifted-program` без `migration`/манифеста даёт 0%, даже если IR-подъём сгенерировал читаемый TS: механический лифт не считается семантическим пересказом (иначе метрика была бы тривиально 100% у любой игры).
- История хранит компактные снимки (счётчики/хеши источников/дельты), а не полные отчёты прошлых версий; по истории видно рост, но не детальный состав каждой версии.
- В отчёт не попадают ROM-пути/байты ROM и пути к файлам; отчёт и манифест-входы — локальные производные данные в gitignored `workspace/`.
