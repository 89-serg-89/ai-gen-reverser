# Версии контрактов и миграции (`contract-versions`, Этап 15.3)

Контракты проекта версионируются полем `schemaVersion` (целое, обычно `1`; `BasePack` — `2`,
`SoundBank` — `2`). Чтобы версии не расползались по коду и будущие изменения можно было
переносить без ручной правки артефактов, в 15.3 добавлены единый реестр контрактов и движок
цепочечных миграций.

## Реестр `contract-versions.ts`

`packages/contracts/src/contract-versions.ts` (браузерно-безопасен, без Node-builtins):

- `CONTRACT_DESCRIPTORS` — единственный список метаданных контрактов:
  `{ id, kind: "artifact"|"config"|"report"|"state", format: string|null, currentVersion,
  supportedVersions, pathHints, description }`. Для контрактов с полем `format`
  (`exact-core`, `quality-passport`, `game-budgets`, `contract-migrations`, диагностические
  отчёты Extractor и т.д.) `format` заполнен; для документов без поля `format`
  (`remake-pack`, `base-pack`, `project`, `sound-bank`, `full-report`) — `null` и
  подсказки по имени файла (`pack.json`, `base.json`, `project.json`, `manifest.json`, …).
  Версии/литералы импортируются из самих контрактов, где они экспортированы (для форматов
  Extractor значения синхронизированы).
- `getContractDescriptor(id)`, `getContractDescriptorByFormat(format)`,
  `findContractDescriptorByPathHint(relativePath)`.
- `detectContractDocument(value, { relativePath?, contractId? })` — без полной валидации
  определяет `descriptor`, фактический `format`/`schemaVersion`, способ (`format` /
  `path-hint` / `explicit`) и статус:
  `current` — равна `currentVersion`; `outdated` — входит в `supportedVersions` и меньше
  текущей; `unsupported-old` — меньше текущей и не входит; `unsupported-future` — больше
  текущей; `unversioned` — нет целого `schemaVersion >= 0`; `unknown-format` — контракт не
  опознан. Если в документе есть непустой `format`, поиск по имени файла **не** применяется
  (неизвестный `format` не маскируется под `pack.json`).
- `contractRegistryFingerprint()` — SHA-256 канонического JSON реестра (id/kind/format/версии);
  `CONTRACT_REGISTRY_VERSION = 1`; используется в отчёте миграций для проверки дрейфа.
- `CONTRACT_VERSION_POLICY`: миграции только вперёд (`fromVersion < toVersion`), цепочка
  обязана быть непрерывной и закончиться на `currentVersion`; будущие версии не читаются
  молча, а получают `unsupported-future`.

## Миграции

`services/extractor/src/core/contract-migrations.ts`:

```ts
export interface ContractMigration {
  contractId: string;
  fromVersion: number;
  toVersion: number;
  description: string;
  migrate(document: Record<string, unknown>): Record<string, unknown>;
}
```

- `CONTRACT_MIGRATIONS: readonly ContractMigration[]` — встроенный реестр миграций. На 15.3
  все контракты находятся в первых поддерживаемых версиях, поэтому список пуст; при
  следующем изменении схемы миграция добавляется сюда (`fromVersion → toVersion`, функция
  обязана вернуть объект с `schemaVersion = toVersion`). Движок уже исполняет произвольные
  цепочки (`v0 → v1 → v2 …`), проверяет монотонность/циклы/конец на `currentVersion`.
- `applyContractMigrations(input, { contractId?, relativePath?, migrations?, validate? })` —
  чистая функция: клонирует документ через JSON, применяет шаги, собирает `steps[]`
  (`fromVersion`/`toVersion`/`description`), при `validate !== false` валидирует результат
  текущим парсером контракта (если он есть в `CONTRACT_VALIDATORS`: `remake-pack`, `base-pack`,
  `project`, `project-export`, `exact-core`, `lifted-program`, `subsystem-migration`,
  `generated-rules`, `mutability-markup`, `semantic-coverage`, `semantic-retelling`,
  `quality-passport`, `process-queue`, `process-queue-cache`, `game-budgets*`, `vdp-state`,
  `remake-save-state`, `sound-bank`). Ошибки: `unknown-format`, `unversioned`,
  `unsupported-future`, `unsupported-old`, `no-migration-path`, `invalid-chain`,
  `migration-failed`, `invalid-result` (тексты санитизированы).
- `validateContractDocument(contractId, input)` — валидация текущей версии (если валидатор
  зарегистрирован); `hasContractDocumentValidator`.

## CLI `migrate-contracts`

```bash
node dist/index.js migrate-contracts [--game <slug>] [--write] [--check] [--output <path>]
```

- Сканирует обычные `.json`-файлы в `workspace/extracted/` (или только
  `workspace/extracted/<slug>/` с `--game`), не следуя symlink'ам (symlink-записи
  пропускаются с warning); `extracted` и каталог игры — настоящие каталоги, realpath внутри
  workspace; лимиты: глубина 16, 20 000 JSON-файлов, 200 000 записей ФС, суммарный объём
  читаемых JSON ≤128 МиБ, файл ≤16 МиБ (больший файл с известным именем контракта → `skipped`). Файл самого отчёта (по `--output`) исключается из сканирования.
- Каждый файл определяется по `format` или имени (`detectContractDocument`); неизвестные JSON
  игнорируются. Известный файл с битым JSON → `invalid` (для файлов с `pathHint`).
- Записи отчёта: `{ path, contractId, format, fromVersion, toVersion, status, steps[], error }`,
  строго отсортированы по `path`; статусы: `current`, `would-migrate` (dry-run),
  `migrated` (`--write`), `unsupported` (будущая/старая версия или нет пути миграции),
  `invalid` (JSON/миграция/валидация/запись), `skipped` (например, слишком большой файл).
  Для мигрированных документов результат валидируется текущим парсером контракта (если его
  нет — warning).
- Dry-run по умолчанию файлы не меняет. `--write` перезаписывает успешно мигрированные
  документы атомарно (temp с `randomUUID`, флаг `wx` + `rename` в том же каталоге; перед
  записью и повторно перед `rename` проверяются `lstat`/`realpath` цели и родителя;
  не-обычный файл/symlink — отказ). Пути/`contractId`/`format` в отчёте не допускают
  управляющих символов (защита логов/консоли), валидаторы ищутся через `Object.hasOwn`.
- `--check`: код 1, если остаются `would-migrate` (без `--write`), `unsupported`, `invalid`
  или `skipped`; иначе 0. Ошибки опций/путей/сканирования — код 1.
- Отчёт `contract-migrations` v1 (`packages/contracts/src/contract-migrations.ts`) пишется
  атомарно в `extracted/contracts/migrations.json` (`--output`, только `.json` внутри
  `workspace/extracted/`): `schemaVersion`, `format`, `source`, `registryVersion`,
  `registryFingerprint`, `mode {write}`, `entries[]`, `summary {scanned, current, migratable,
  migrated, unsupported, invalid, skipped}`, `warnings[]`. Валидатор
  (`validateContractMigrationsReport`) сверяет `registryVersion`/`registryFingerprint` с текущим
  реестром, проверяет сортировку/уникальность путей, континуальность шагов, согласованность
  статусов/ошибок с `mode.write` и пересчитывает сводку.

## Тесты и ограничения

- `tests/contract-migrations.test.ts`: уникальность id/форматов и fingerprint реестра,
  детекция (`format`/`path-hint`/future/old/unversioned/unknown), цепочка `0→1→2`, ошибки
  цепочки/миграции/валидации, скан и классификация файлов (dry-run/`--write`, фильтр `--game`,
  битый JSON, symlink/junction), валидатор отчёта, CLI (отчёт, исключение самого отчёта,
  `--check`, негативы/path-guard/symlink-цель).
- Ограничения: на 15.3 реальных старых версий контрактов нет — встроенный список миграций пуст,
  поэтому CLI в основном проверяет актуальность/unsupported и готов к добавлению миграций;
  миграция выполняется по одному документу без транзакции на весь корпус (частично
  перезаписанные файлы при сбое между файлами остаются мигрированными, повторный запуск
  идемпотентен); файлы >16 МиБ не мигрируются (`skipped`); валидация `current`-документов при
  сканировании не выполняется (только определение версии).
