# Правовой контур (этап 15.4)

Канон: ROM и производные от ROM (извлечённые ассеты/данные, `Base Pack`, точное ядро
`exact-core`/WASM, ROM-образ `program.linked.rom`, рекомпилированный код) хранятся только
локально в gitignored `workspace/` и не публикуются. Публикуемый артефакт — либо
**проект-ремейк** (`remake-project`: web-сборка без ROM-образа, точного ядра,
рекомпилированного кода и native-сцен), либо **пользовательская сборка из своего ROM**
(`own-rom-build`: явная декларация пользователя, что сборка содержит производные его
собственного ROM). Контракт и чистые проверки — `packages/contracts/src/legal-contour.ts`,
движок — `services/extractor/src/core/legal-contour.ts`.

## Классификация артефактов

`workspace/roms/` учитывается отдельной секцией отчёта `roms { path, scope: "local-only", files, bytes }`
(файлы `.gen/.bin/.md/.smd`), а не категорией игры.

| Категория | Пути (в `workspace/extracted/<game>/`) | Хранение |
| --- | --- | --- |
| `extracted` | `manifest.json`, `graphics/`, `sounds/`, `logic/`, `lifted/`, `analysis/`, … | `local-only` |
| `remake-base` | `remake/base/**` (`base.json`, `assets/core/**`) | `local-only` |
| `exact-core` | `core/**` (`*.wasm`, `program.linked.rom`, `exact-core.json`, `linked-core.json`) | `local-only` |
| `remake-pack` | `remake/pack.json`, `remake/project.json`, `remake/assets/**` | `local-only` |
| `project-export` | `remake/project-export.json` (слои `patches`/`overrides` могут нести производный код) | `local-only` |
| `web-build` | `remake/web/**` | `publishable` только при валидной декларации `build.json.legal`, иначе `local-only` |

`build.json.legal` (декларация `legalBuildDeclarationSchema`, `.strict()`):
`publication` (`local-build` | `remake-project` | `own-rom-build`), `scope` (`local-only` |
`publishable`), `containsRomDerivatives`, `containsRomImage`, `containsRecompiledCore`,
`nativeScenes`, `notice`, `ownRomAttestation?` (`{ declared: true, statement }` — только для
`own-rom-build`). Инварианты: `local-build` ⇒ `local-only`; `remake-project`/`own-rom-build` ⇒
`publishable`; `remake-project` не может содержать производные ROM (`containsRomDerivatives:
false`, `nativeScenes: 0`); `own-rom-build` требует `ownRomAttestation` и всегда объявляет
`containsRomDerivatives: true` (даже без native-сцены — это сборка из своего ROM);
publishable-сборка с производными допустима только как `own-rom-build`. Движок сверяет
`nativeScenes` с фактом `embedded.baseCore`: base-core при `nativeScenes: 0` или native-scene
без base-core — нарушение.

## Сборка (`buildRemakeWeb` / `build-remake`)

`buildRemakeWeb({ publication })`, `publication: "local-build"` по умолчанию:

- **`local-build` (`--local`)** — локальная сборка (`scope: "local-only"`): при наличии
  native-сцены встраивает base-only `kind: "core"` ассеты (`exact-core.json`,
  `linked-core.json`, WASM, ROM-образ) как раньше; не предназначена для публикации.
- **`remake-project` (`--publish`)** — публикуемый проект-ремейк (`scope: "publishable"`):
  native-сцены/exact-core/ROM-образ не встраиваются; если в паке есть native-сцена (или
  иное встраивание base-core), сборка отклоняется ошибкой `Legal contour violation`
  (отключите `remake.native` в конфиге игры или используйте `own-rom-build`).
- **`own-rom-build` (`--own-rom`)** — пользовательская сборка из своего ROM
  (`scope: "publishable"`, `ownRomAttestation` с текстом
  `LEGAL_OWN_ROM_ATTESTATION`): может встраивать exact-core/ROM-образ для native-сцены.
- Этап 17.5: дополнительно к правовому контуру `buildRemakeWeb` проверяет диспетчер
  функций (`function-dispatch`, `knowledge/function-dispatch.md`): `remake-project`
  требует, чтобы все игровые функции были `open` (override только поверх open; `native`
  — локальный оракул), иначе ошибка `Function dispatch violation`; `local-build`/
  `own-rom-build` работают в режиме `local-oracle`, а план пишется в
  `build.json.functionDispatch`.
- Флаги CLI `--local`/`--publish`/`--own-rom` взаимоисключающие; по умолчанию `--local`.
  `build.json.legal` всегда присутствует и дублируется в выводе CLI.

## Studio

`POST /studio/<game>/api/publish` принимает JSON-объект `{}` или `{ mode }`:
`mode: "remake-project"` (по умолчанию — публикация проекта-ремейка) либо
`mode: "own-rom-build"` (явная сборка из своего ROM). Неизвестные поля/режимы → 400, ошибка
правового контура Builder → 422; `output.legal` дублирует декларацию из `build.json`.
UI-панель публикации содержит выбор режима (`select[name="mode"]`); экспорт
`project-export.json` остаётся локальным (`includes{baseAssets:false,romImage:false}`) и
выполняется отдельной кнопкой.

## Проверка (`legal-contour`)

Движок `runLegalContour({ workspaceRoot, games? })` сканирует `workspace/extracted/<game>/`
(явные slug'и или автообнаружение: только реальные каталоги с валидным id и признаками игры
`manifest.json`/`remake`/`core`, без symlink'ов и служебных каталогов `legal`/`corpus`/`queue`)
и `workspace/roms/`: не обходит symlink'и (пропускает и предупреждает), ограничен по глубине
(32) и числу записей (200 000), `build.json` читает с лимитом 1 МиБ. Для каждой `remake/web/` проверяется согласованность `build.json.legal` с
фактом `embedded.baseCore`: `remake-project` с base-core/производными, `own-rom-build` без
аттестации, publishable-сборка с производными без `own-rom-build`, противоречивые флаги и
отсутствие `build.json` — нарушения. Устаревший `build.json` без `legal` и без `base-core`
считается `remake-project` с предупреждением; с `base-core` — нарушение (нужна пересборка).

Отчёт `legal-contour` v1 (`format: "legal-contour"`, `schemaVersion: 1`, `contentHash` по
каноническому JSON): `roms { path, scope, files, bytes }`, `games[] { game, artifacts { total,
localOnlyFiles/Bytes, publishableFiles/Bytes }, categories[] { category, scope, files, bytes },
publications[] { kind, path, publication, scope, containsRomDerivatives, containsRomImage,
containsRecompiledCore, nativeScenes, ownRomAttestation, violations[] }, violations[],
warnings[] }`, `summary`, `ok` (`violations === 0`), `warnings`. Сериализация детерминирована
(2 пробела + `\n`), валидация проверяет `contentHash`, суммы счётчиков и `ok`.

CLI `legal-contour [game]... [--output <path>]` пишет отчёт атомарно в
`workspace/extracted/legal/report.json` (или `--output`, только `.json` внутри
`workspace/extracted/`); печатает сводку/нарушения; код 0 при `ok:true`, 1 при нарушениях или
ошибках опций/путей. В реестр контрактов (`contract-versions.ts`) добавлен descriptor
`legal-contour`.

## Ограничения

- Классификация по путям/декларациям, а не по анализу происхождения байтов: `remake-project`
  не доказывает авторство всех ассетов ремейка, а `own-rom-build` — юридическую чистоту ROM
  пользователя (это явная аттестация пользователя, а не проверка).
- `legal-contour` не обращается к git и не проверяет историю коммитов; исключение
  `workspace/roms/`, `workspace/extracted/`, `workspace/oracle/`, `workspace/traces/`,
  `workspace/browsers/` из git обеспечивается `.gitignore` и тестами границ.
- Отчёт — локальный артефакт в `workspace/extracted/legal/`, не коммитится; он не является
  юридической консультацией.
