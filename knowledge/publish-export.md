# Публикация и экспорт проекта (этап 13.7)

Шаг закрывает контур «доработал в Studio → опубликовал» и отдельный перенос
правок без базы. Публикация — это обычная сборка «Base Pack + Project»
(`buildRemakeWeb`), запускаемая из Studio UI одной кнопкой; экспорт проекта —
versioned JSON-документ `project-export` v1 только со слоями `Project`, без
байтов базовых ассетов и ROM-образа.

## Границы и внедрение

- **Studio не импортирует Builder** (`studio → {contracts, runtime, sdk}`).
  Маршруты `/api/publish` и `/api/export-project` вызывают внедрённый
  `StudioPublishService` (`services/studio/src/studio-publish.ts`):
  `build(request)` → сборка web-релиза, `exportProject(request)` → запись
  `project-export.json`.
- **CLI-слой** (`src/index.ts`) собирает адаптер `createStudioPublishService()`
  поверх `buildRemakeWeb`/`exportProject` и передаёт его в
  `startWebServer({ publishService })` (для `web` и `build-remake --serve`).
  Без внедрённого сервиса API отвечает `503`.
- Публикация и экспорт пишут только в `workspace/extracted/<game>/` (Builder
  проверяет пути и symlink); Base Pack (`remake/base/`) не изменяется.
- В документ экспорта не попадают `base.json`, байты базовых ассетов, файлы
  `assets/core/…` (включая `program.linked.rom`) и ROM-поля.

## Экспорт проекта (`project-export` v1)

Контракт — `packages/contracts/src/project-export.ts`:

```json
{
  "format": "project-export",
  "schemaVersion": 1,
  "game": "dune",
  "base": { "schemaVersion": 2, "game": "dune", "contentHash": "<sha256>", "title": "Dune" },
  "includes": { "baseAssets": false, "romImage": false },
  "project": { "schemaVersion": 1, "id": "project-dune", "layers": [] }
}
```

- `project` — полный валидный `Project` (слои `assets/data/bindings/hooks/
  overrides/patches/new`, `conflictPolicy`, `provenance`, `contentHash`).
  Байты заменяемых/новых ассетов, `code`/`handler`/`patch` уже inline в слоях
  (base64/строки) — JSON самодостаточен для слоёв, но не заменяет базу.
- `includes` фиксирует `baseAssets: false`, `romImage: false`; документ
  проверяется `validateProjectExport`/`parseProjectExport`/
  `parseProjectExportJson` (оболочка + `parseProject` + согласованность
  `game`/`base`).
- `stringifyProjectExport` детерминирован: 2 пробела + завершающий `\n`.
- Builder: `exportProject({ game?, workspaceRoot?, projectPath?, outputPath? })`
  (`services/builder/src/project-export.ts`) пишет по умолчанию
  `workspace/extracted/<game>/remake/project-export.json`; `--output` — только
  внутри `workspace/extracted/` (лексически и через realpath/symlink), перезапись
  `remake/base/`, `remake/project.json`, `remake/pack.json`, `manifest.json` и
  `report.md` запрещена. `projectPath` — явный файл проекта только внутри
  `workspace/` (относительно workspace или абсолютный, symlink/realpath-проверка).
  Без `project.json`, но при наличии `base.json` экспортируется пустой проект
  для этой базы с предупреждением. Несовместимый с текущей базой проект не
  блокирует экспорт: слои выгружаются как есть, в `warnings` пишется
  `rebase required before build`.
- Результат: `{ game, exported, project, exportPath, absoluteExportPath, bytes,
  sha256, layers, changes, warnings }`; `layers`/`changes` считают только
  активные (`enabled: true`) слои, как `resolveProjectPlan`; после записи файл
  перечитывается `parseProjectExportJson`.
- Автоподбор игры (без `game`) рассматривает только каталоги с
  `remake/project.json` или `remake/base/base.json`; каталоги только с
  `manifest.json` игнорируются.
- CLI: `export-project [game] [--project <path>] [--output <path>]`
  (печатает `Project export: workspace/...`, число слоёв/изменений, размер,
  sha256).

## Публикация одной кнопкой из Studio

Маршруты (`services/studio/src/studio-routes.ts`):

| Метод | Путь | Ответ |
| --- | --- | --- |
| `POST` | `/studio/<game>/api/publish` | `{ ok, game, published: true, output{ url, packPath, basePath, projectPath?, outputDir, indexPath, runtimePath, manifestPath }, manifest, warnings, projectContentHash, revision, state }` |
| `POST` | `/studio/<game>/api/export-project` | `{ ok, game, export{ path, relativePath, url, bytes, sha256, layers, changes, projectContentHash, includes }, warnings, projectContentHash, revision, state }` |

- Оба маршрута требуют `Content-Type: application/json` (тело `{}`, до 64 КиБ),
  проверяют `Origin` при наличии (как `/api/edit`/`/api/rebase`), доступны
  только методом `POST` (иначе 405/415/413/403).
- Валидация публикации до вызова Builder: невалидный `project.json` → 409;
  проект несовместим с текущей Base Pack (нужен rebase) → 409; неразрешённые
  конфликты слоёв (`resolveProjectPlan(...).ok === false`) → 409
  (в ответе `conflicts`). Экспорт проекта проверяет только парсинг
  `project.json` (невалидный → 409), но не совместимость с базой.
- После успеха ответ содержит перечитанный `state` (`StudioWorkspaceSnapshot`)
  и `revision`; `web`/`build.json` обновляются, `output.url` —
  `/remake/<game>/`. `export.url` — ссылка `/raw/<game>/remake/project-export.json`
  (если файл внутри каталога игры), `export.relativePath` — путь относительно
  игры.
- UI (`services/studio/src/studio-render.ts`,
  `services/studio/src/studio-client-source.ts`): панель `#panel-publish`
  с формами `form[data-publish-form]` («Опубликовать игру») и
  `form[data-export-project-form]` («Экспортировать JSON-слои»), корень
  `data-studio-root` получает `data-publish-url`/`data-export-project-url`,
  результаты выводятся в `[data-publish-result]` через DOM `textContent`/`a`
  (без inline-JS/`eval`), новый `revision` применяется к hot reload/iframe.
- Сборка — тот же `buildRemakeWeb`: `remake/pack.json`, `remake/assets/`,
  `remake/web/{index.html,runtime.js,build.json}`; бюджеты/встраивание core
  (только при native-сцене) и юридические ограничения не меняются.

## Ограничения

- Публикация асинхронная (`await viteBuild` в `buildRemakeWeb`); операции
  `publish`/`export-project` в CLI-адаптере `createStudioPublishService`
  сериализуются очередью, чтобы параллельные запросы не перезаписывали файлы
  одного `remake/`. Правка `project.json` во время сборки не блокируется —
  сборка читает проект на момент вызова, ответ возвращает актуальные
  `revision`/`state`.
- Ошибки внедрённого сервиса публикации/экспорта возвращаются как 422 с
  текстом ошибки (валидация проекта/базы/конфликтов выполняется до вызова и
  даёт 409).
- Публикуемый `remake/web/` — статический браузерный рантайм; для реальной
  игры нужен ваш собственный ROM (рекомпилированный код — производная ROM,
  только локально) или semantic-remake проект. Экспорт проекта не даёт
  работающей игры без подходящей Base Pack.
- `project-export.json` не содержит байтов базовых ассетов и ROM-образа;
  для сборки на другой машине нужна та же (или перебазированная) Base Pack.
  Слои `patches`/`overrides` могут содержать фрагменты открытой логики —
  производной ROM; экспорт хранится только локально (gitignored
  `workspace/extracted/`) и не публикуется.
- Внедрённый `StudioPublishService` описывает только web-сборку и экспорт
  проекта; публикации во внешние реестры/хостинги нет.
