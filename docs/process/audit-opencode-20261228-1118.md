# Аудит этапа 13.7 (публикация одной кнопкой и экспорт проекта отдельно от базы)

Дата: 2026-12-28, аудитор: opencode (subagent, read-only)
Диапазон: незакоммиченное рабочее дерево поверх HEAD `89a5e7e` (этап 13.6).

## Вердикт

Этап 13.7 реализован в духе проекта и в целом готов к закрытию: контракт `project-export` v1 действительно выгружает только `Project` (слои/политику/происхождение) со ссылкой на базу и без байтов базовых ассетов/ROM-образа; Builder `exportProject` пишет `workspace/extracted/<game>/remake/project-export.json` с symlink-проверкой выхода и не трогает Base Pack; граница монорепозитория соблюдена (Studio не импортирует Builder, а внедряемый `StudioPublishService` собирается в `src/index.ts` и передаётся в `startWebServer` для `web` и `build-remake --serve`); маршруты `POST /api/publish` и `POST /api/export-project` переиспользуют общий JSON-парсер/`checkSameOrigin`/маппинг ошибок, UI-панель работает через DOM без `eval`/inline-JS, документация (`knowledge/publish-export.md`, `docs/architecture.md`, `docs/history.md`, `ROADMAP.md`, `AGENTS.md`, `README.md`, `docs/cli.md` — `docs:check` зелёный) согласована, все гейты (`npm test`, `npm run typecheck`, `npm run build`) зелёные, юридический контур репозитория не нарушен (новые файлы — только исходники/текст/синтетические тесты, без ROM-байтов; экспорт пишется в gitignored `workspace/extracted/`). Замечания не блокирующие: новый `--project` в `exportProject` (и его CLI) читает произвольный путь вне `workspace/` без path-guard (в отличие от `rebase-project`), публикация фактически асинхронна (Vite-сборка `await`), поэтому утверждение документации «сервер не обслуживает другие запросы» неверно и возможна гонка параллельных публикаций/правок; есть мелкие пробелы валидации конверта и документации. Рекомендуется закрыть P1-1 (и, желательно, P2 из списка) до финального отчёта; P0 нет.

## Сильные стороны

1. Чистый контракт экспорта: `packages/contracts/src/project-export.ts` — оболочка `{format, schemaVersion, game, base{game,contentHash,title}, includes{baseAssets:false, romImage:false}, project}`, `parseProject` внутри валидации, согласованность `game`/`base.*` проверяется явно, `stringifyProjectExport` детерминирован (`JSON.stringify(...,2)+"\n"`), после записи файл перечитывается тем же парсером (`services/builder/src/project-export.ts:214-216`). В экспорт не попадают `base.json`, байты базовых ассетов и `assets/core`/`romImage`.
2. Границы и внедрение соблюдены: `services/studio/src/studio-publish.ts` — чистый интерфейс без импортов; Studio не импортирует Builder/Extractor; адаптер `createStudioPublishService` живёт в `src/index.ts:200-244` и передаётся в `startWebServer({ publishService })` и для `web`, и для `build-remake --serve`; без сервиса API отвечает 503. `tests/boundaries.test.ts` зелёный.
3. Безопасность HTTP/UI на уровне существующих маршрутов: оба новых POST используют `checkSameOrigin` + `readJsonBody(req, 64 KiB)` (JSON-only, 413/415/400), `checkMethods(["POST"])` (405), проверяют `projectError`/`checkProjectBase`/`resolveProjectPlan` → 409; UI (`studio-render.ts:474-497`, `studio-client-source.ts:238-350`) выводит результаты только через `textContent`/созданные `a`, ссылки формируются из серверных путей с `encodeURIComponent`, `eval` отсутствует, hot reload revision сохранён.
4. Path-guard/symlink в Builder: `resolveGameDir` проверяет id по `identifierPattern`, лексический `isInside` и realpath для каталога игры/`extracted`; вывод в Builder проверяется и лексически, и через `resolveRealPath` (включая несуществующий хвост пути), `base.json`/`project.json` по умолчанию проверяются на symlink-выход; `resolveStudioGameDir` в Studio также защищает `game` от traversal.
5. Документация и тесты: `knowledge/publish-export.md` (+ индекс), `docs/architecture.md`, `docs/history.md`, `ROADMAP.md`, `AGENTS.md`, `README.md`, `src/cli-commands.ts` → `docs/cli.md` (`docs:check` зелёный); `tests/publish-export.test.ts` покрывает контракт, Builder (детерминизм, отсутствие байтов базы/копии ассетов, `--output` guard, пустой проект, старая база), CLI (`export-project`, unknown option, missing), HTTP (200/409/403/405/415/503), реальную сборку `buildRemakeWeb` с применением правок и неизменностью базы, скачивание `/raw/...`.

## Проблемы

### P0

Нет.

### P1

**P1-1. `--project` в `exportProject`/`export-project` читает файл вне `workspace/` без path-guard и symlink-проверки**
- `services/builder/src/project-export.ts:143-151`: при явном `projectPath` путь резолвится как абсолютный или относительно `workspaceRoot`, проверяется только `existsSync/statSync`, затем читается `fs.readFileSync` без `resolveExistingInsideWorkspace`/realpath. В отличие от этого, `rebase-project` в том же репозитории требует `resolveExistingInsideWorkspace` (`src/index.ts:2752-2758`) и проверяет, что файл не выходит из каталога игры через symlink; значение по умолчанию (`project.json`) в `exportProject` symlink-проверку имеет (`:153-158`), а явный `--project` — нет.
- Почему важно: инвариант AGENTS — CLI/инструменты работают только внутри `workspace/` (входные файлы — из `workspace/`), path-guard + realpath-проверки обязательны; явный `--project` — новый публичный вход, который сейчас позволяет прочитать произвольный файл с диска (и симлинк на файл вне `workspace/`), что расходится с соседним `rebase-project` и с «единым» поведением `--project`. (У `remake`/`build-remake --project` та же слабость — это существующий долг, но новый код не должен его тиражировать.)
- Фикс: для `options.projectPath` использовать `resolveExistingInsideWorkspace` (с учётом `workspaceRoot`) + realpath-проверку внутри `workspaceRoot`/каталога игры; в CLI (`src/index.ts:2638-2681`) передавать `--project` как относительный к `workspace` или явно отклонять пути вне `workspace` с понятной ошибкой; обновить `knowledge/publish-export.md:53` и `docs/cli.md` (через `src/cli-commands.ts`), добавить тест на отказ `--project` вне `workspace`/через symlink.

### P2

**P2-1. Публикация — асинхронная сборка без сериализации; утверждение документации о «синхронности» неверно**
- `services/studio/src/studio-routes.ts:294-303` (`await options.publishService.build(...)`), адаптер `src/index.ts:203-222` → `buildRemakeWeb`, внутри `services/builder/src/remake-build.ts:291` `await viteBuild(...)`. Пока идёт сборка, event loop Studio свободен и сервер продолжает обслуживать запросы (вопреки `knowledge/publish-export.md:100-102`: «Публикация синхронна… на время сборки сервер не обслуживает другие запросы»).
- Почему важно: (а) документация вводит в заблуждение; (б) два параллельных `POST /api/publish` (двойной клик/вторая вкладка) или публикация + `POST /api/edit`/`/api/rebase` могут перемежать запись `pack.json`, `remake/web/*` и `project.json`: между предпроверкой (`:271-292`) и фактическим чтением проекта в `buildRemakeWeb` есть TOCTOU-окно, а параллельные сборки пишут в один и тот же `remake/web/` и `pack.json` без блокировки. В результате веб-сборка может соответствовать не тому состоянию проекта, что вернулось в ответе/`state`.
- Фикс: ввести in-process мьютекс/флаг «публикация уже идёт» на игру (второй параллельный запрос — 409/423) и, по возможности, перепроверять `contentHash` проекта перед сборкой; в документации честно написать «асинхронная сборка в процессе сервера, без блокировки HTTP; параллельные запросы сериализуются/отклоняются».

**P2-2. Ошибки сборки/экспорта из внедрённого сервиса отдаются как 500 с сырым текстом**
- `services/studio/src/studio-routes.ts:294-303` и `:347-360`: вызовы `publishService.build/exportProject` не обёрнуты; ошибки `buildRemakeWeb` (`RemakeAssemblyError` на неизвестных целях bindings/overrides, отказ записи по symlink, отсутствие `project.json`/`base.json` при экспорте) попадают в общий catch `handleStudioRequest` (`:797-816`) как `500 { ok:false, error }`. Документированные ответы — 200/409/503.
- Почему важно: для пользователя Studio «409/структурированная ошибка» — ожидаемая реакция на конфликт/невалидный проект; 500 c внутренним сообщением пути/стека выглядит как сбой сервера и не даёт UI показать понятную причину.
- Фикс: обернуть вызовы в try/catch и мапить известные ошибки (`RemakeAssemblyError`, ошибки валидации/`ProjectExport`-ошибки, отсутствие проекта) в 409/422 с прежним JSON-форматом; неожиданные — оставить 500. Тест на 409 при сбое сборки из-за невалидной цели.

**P2-3. Валидация `relativePath` в маршруте экспорта пропускает `".."` и `"."` как целый путь**
- `services/studio/src/studio-routes.ts:352-359`: проверки `!startsWith("../")`, `!startsWith("/")`, `!includes("\\")` не отсекают `relativePath === ".."` / `"."`; тогда `rawUrl` = `/raw/<game>/..` (URL-нормализация уведёт на уровень выше; `/raw` сам защищён realpath-проверкой, ущерба нет, но ответ отдаёт некорректную ссылку и `relativePath`).
- Фикс: проверять сегменты (`relativePath.split("/").every((s) => s !== "" && s !== "." && s !== "..")`) или `path.posix.normalize(relativePath) === relativePath` + запрет `.`/`..`-сегментов.

**P2-4. Валидация конверта `project-export` не строгая: лишние поля в `base`/корне принимаются**
- `packages/contracts/src/project-export.ts:51-61, 93-122`: `base: z.unknown()`, `project: z.unknown()`, корневой объект zod по умолчанию strip-ит неизвестные ключи, а `base` не проверяется на лишние поля (например, `base: { … , assets: {...}, romImage: "..." }` пройдёт `validateProjectExport`, т.к. сверяются только `game/contentHash/schemaVersion/title`; в результат такие поля не попадают — санитизация есть, но «принять документ с базовыми ассетами как валидный экспорт» противоречит смыслу `includes`).
- Фикс: описать `base` явной `.strict()`-схемой (`schemaVersion`/`game`/`contentHash`/`title?`) и `.strict()` на корне; добавить тест с лишними полями (`base.assets`, `base.remake`, `romImage` на верхнем уровне) → отказ.

**P2-5. Несоответствие `extractedRoot`/`workspaceRoot` для внедрённого сервиса при нестандартном `extractedRoot`**
- `services/studio/src/server.ts:607` вычисляет `workspaceRoot: path.resolve(options.workspaceRoot ?? path.dirname(extractedRoot))`, а `StudioPublishService.build/exportProject` получает `workspaceRoot` и `extractedRoot` (`services/studio/src/studio-publish.ts:5-9`), но и CLI-адаптер (`src/index.ts:224-227`), и тестовый адаптер (`tests/publish-export.test.ts:130-131`) используют `workspaceRoot` и **игнорируют** `extractedRoot`, а Builder жёстко смотрит в `<workspaceRoot>/extracted/<game>`. Если сервер запущен с `extractedRoot` не равным `<workspaceRoot>/extracted` (опция `WebServerOptions.extractedRoot`), Studio показывает игры из одного каталога, а публикация/экспорт работают с другим (или падают).
- Почему важно: латентная поломка контракта внедрения при использовании документированной опции; в тестах/CLI пути совпадают, поэтому дефект не виден.
- Фикс: либо требовать/валидировать `extractedRoot === path.join(workspaceRoot, "extracted")` и явно об этом писать, либо передавать `extractedRoot` в Builder (добавить опцию `extractedRoot` в `exportProject`/`exportRemakePack`/`buildRemakeWeb`), либо не передавать `extractedRoot` в `StudioPublishRequest` как «лишнее» поле и брать `workspaceRoot` из `WebServerOptions` в момент старта.

**P2-6. Документация: карта кода `contracts` в AGENTS.md не обновлена, юридическая оговорка к экспорту неполна**
- `AGENTS.md:77` (карта `packages/contracts/src`) не содержит `project-export.ts`, хотя все остальные контракты перечислены; `packages/contracts/src/index.ts` не реэкспортирует `project-export.ts` (остальные контракты реэкспортируются; подпуть `@ai-gen-reverser/contracts/project-export.js` работает через `./*.js`).
- `knowledge/publish-export.md:42-43, 98-108`: сказано, что в экспорт не попадают байты базовых ассетов/ROM-образа, но не оговорено, что `patches`-слои содержат inline unified diff (включая контекстные строки открытой логики TS, производной от ROM), а `overrides`/`hooks` — код пользователя; то есть `project-export.json` — тоже производный от ROM артефакт (только локально, не для публикации/коммита), если в проекте есть патчи/оверрайды. Юридический раздел README/`publish-export.md` ограничивается `remake/web/`.
- Фикс: добавить `project-export.ts` в карту кода AGENTS (и при желании `export * from "./project-export.js"` в `index.ts`); дополнить `knowledge/publish-export.md` явной оговоркой: экспорт с `patches`/`overrides` — производная ROM, хранится только в gitignored `workspace/extracted/`, не коммитится/не публикуется без прав на код; `includes` гарантирует отсутствие байтов базовых ассетов и ROM-образа, но не отсутствие фрагментов производного кода в слоях.

**P2-7. Мелкие неточности счётчиков/подбора игры**
- `services/builder/src/project-export.ts:226-227`: `layers`/`changes` считают все слои/изменения, включая `enabled:false` (в `resolveProjectPlan` неактивные слои отбрасываются); CLI печатает «Project layers: N layer(s), M change(s)» — при отключённых слоях число вводит в заблуждение.
- `services/builder/src/project-export.ts:72-85`: автоподбор игры включает каталоги только с `manifest.json`; если в `extracted/` есть распакованная, но ещё не собранная в Base Pack игра, `export-project` без `<game>` может выбрать её и упасть с «Project not found» вместо выбора игры с проектом/базой.
- Фикс: считать `layers`/`changes` по активным слоям (или печатать оба числа); для автоподбора приоритет `remake/project.json`/`remake/base/base.json`, а `manifest.json` — только если других кандидатов нет (или исключить).

## Пробелы тестов

Покрыто хорошо: контракт/валидация/детерминизм `project-export`; Builder-экспорт (отсутствие байтов базовых ассетов и копии `base/`, `--output` вне `extracted` отклоняется, пустой проект без `project.json`, предупреждение о несовместимой базе, повторный экспорт с тем же sha256); CLI `export-project` (успех/unknown option/missing); Studio UI (панель, формы, `data-*-url`, отсутствие `eval(`); `POST /api/publish` реальной сборкой (`buildRemakeWeb`, правки применены, база не изменена, `build.json.appliedChanges=2`, `/remake/dune/` 200), `POST /api/export-project` + `/raw/...`; 409 (невалидный/устаревший/конфликтный), 403 cross-origin, 405, 415, 503.

Не покрыто:

1. **Path-guard/symlink (P1-1, P2-3):** `exportProject({ projectPath })` вне `workspace`/через symlink; `--project` валидный явный файл; симлинк-`project.json`/`base.json` (предупреждение vs ошибка); `outputPath` через symlink/junction-каталог; `game` с `../`/недопустимыми символами; автоподбор игры (нет кандидатов, несколько кандидатов, каталог только с `manifest.json`).
2. **Маршрут `/api/export-project`:** `Origin` cross-origin (403) — тестируется только для `publish`; `GET/HEAD` (405); тело >64 КиБ (413); пустое/битое JSON (400); ответ при отсутствии `project.json` и `base.json` (сейчас 500); санитизация `relativePath` (`".."`, `.`).
3. **Контракт `project-export` (P2-4):** лишние поля в `base`/корне (в т.ч. `assets`/`romImage`), проект с невалидным `layers`/битым `contentHash` внутри конверта, несовпадение `base.title`, отсутствие `title` в обёртке при наличии в проекте, `stringifyProjectExport` с невалидным входом.
4. **Публикация (P2-1):** параллельные `POST /api/publish` (сериализация/409), публикация во время `/api/edit`/`/api/rebase` (гонка/TOCTOU), публикация игры без `project.json` (только Base Pack), публикация при битом `base.json`/отсутствующей базе (404/422), ошибка `buildRemakeWeb` → ожидаемый статус (P2-2).
5. **UI-клиент:** фактическая отрисовка результата в `[data-publish-result]` (ссылки/скачивание/предупреждения/ошибка) и вызов `applyRevision` — сейчас проверяется только наличие подстрок в исходнике скрипта; кнопка/форма без JS (415) не описаны.
6. **Экспорт всех типов слоёв:** тест использует только `data`-слой; нет кейса с `assets` (`dataBase64`), `hooks`/`overrides`/`patches` (включая diff с контекстом) и `new` — не проверено, что экспорт сохраняет их без потерь и что `includes.baseAssets:false` остаётся правдой; нет проверки отсутствия ключей `core`/`romImage`/`remake`-базы в тексте экспорта.
7. **Границы/регрессия:** нет строки в `tests/boundaries.test.ts` на новые файлы — что `services/studio/src/studio-publish.ts` не импортирует Builder/Extractor, а `packages/contracts/src/project-export.ts` не содержит ROM-полей/base-ассетов.
8. **CLI/документы:** `export-project` с несколькими играми без `<game>`; `export-project --project <path> --output <path>` вместе; `npm run docs:check` в CI-наборе тестов не проверяется тестом (сейчас проверено вручную).

## Результаты прогонов

- `npm test` — 90 файлов passed / 1 skipped; 1120 тестов passed / 15 skipped (включая `tests/publish-export.test.ts` и `tests/boundaries.test.ts`).
- `npm run typecheck` — успешно.
- `npm run build` — успешно (`tsc -b tsconfig.json`).
- `npm run docs:check` — `docs/cli.md is up to date`.
