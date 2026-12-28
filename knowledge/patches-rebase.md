# Слой `patches` и перебазирование проекта (Этап 13.5)

Слой `patches` правит **открытую логику** Base Pack (TS-ассеты функций) без
подмены функции целиком, а перебазирование переносит Project на новую версию
Base Pack той же игры: перепривязывает цели, повторно применяет diff-патчи к
новой открытой логике и возвращает отчёт о конфликтах вместо молчаливой потери
правок.

## Цели и применения патчей (`packages/contracts/src/project-patches.ts`)

- `ProjectPatchChange` (слой `patches`): `targetId`, `format: "ts" | "diff" | "text"`
  (по умолчанию `ts`), `patch`, необязательные `name`/`address` (подсказка цели
  при смене стабильного ID).
- `resolvePatchTarget(base, targetId, hint?)` разрешает цель по стабильному ID:
  - `function:<id|key|name|address>` — функция из `markup.functions`/`logic.functions`;
  - `open:<id|key|name>` — открытая логика из `openLogic.functions` (и связанная
    markup-функция);
  - `asset:<...>` — стабильный ID ассета из `base.assets`;
  - `hint.name`/`hint.address` уточняют цель, если ID/имя/адрес изменились.
- Применение в `assembleRemakePack`:
  - `format: "ts"` / `"text"` — замена текста ассета; для цели-функции `ts`/`diff`
    проверяется, что результат экспортирует функцию с именем цели
    (`findExportedFunctionParams`), иначе `RemakeAssemblyError`;
  - `format: "diff"` — unified diff (`applyUnifiedDiff`), хунки с
    `@@ -a,b +c,d @@`, контекст/удаляемые строки сверяются строго; битый контекст,
    мультифайловый diff и diff без хунков — ошибка;
  - патчи применяются после `overrides` и до `new`; если слой `assets` переименовал
    ассет, цель-функция находится по стабильному ID базового ассета и патчится по
    новому пути;
  - `StudioPreview` применяет `patches` (TS/diff) к байтам предпросмотра, чтобы
    патчи были видны в Studio без финальной сборки; ошибка патча/экспорта —
    `StudioPreviewError`.

## Перебазирование (`services/studio/src/project-rebase.ts`)

- `rebaseProjectToBaseDetailed(project, newBase, options?)` →
  `{ project, report }`:
  - `options.previousBase` — предыдущая Base Pack (если её `contentHash`
    совпадает с `project.base.contentHash`): по ней цель старого ID переносится
    на новую по имени/адресу/пути; без неё цели ищутся только в новой базе;
  - `options.newBaseDirAbs` — каталог `remake/base` новой базы: читает открытую
    логику для повторного применения патчей и проверки контрактов;
    пути проверяются на traversal/symlink;
  - `options.onConflict`: `"error"` (по умолчанию) — `rebaseProjectToBase`
    бросает `ProjectRebaseError` с `report`; `"keep"` — возвращает проект с
    новой привязкой и конфликтами в `warnings`.
- `report` (`ProjectRebaseReport`): `fromBaseHash`, `toBaseHash`, `game`,
  `unchanged`, `ok`, `layers`, `changes`, `remappedTargets[]`, `patches[]`
  (`status: reapplied|applied|skipped|conflict`), `conflicts[]`
  (`{ layerId, changeId?, targetId?, code, message }`), `warnings[]`.
  Коды конфликтов: `missing-target`, `patch-conflict`, `invalid-patch`,
  `contract-mismatch`, `layer-conflict` (новый неразрешённый конфликт слоёв после
  слияния remapped-целей; явные `conflictPolicy.resolutions` переносятся на новый
  `targetId`).
- Что делает перебазирование:
  - слой `patches`: цель переносится; `diff` переприменяется к новой открытой
    логике с поиском сдвинутых хунков (`rebaseUnifiedDiff`, `relocate: true`) и
    **переписыванием заголовков** `@@ -a,b +c,d @@` под новые номера строк, чтобы
    последующая строгая сборка на новой базе прошла; `ts`/`text` проверяются на
    экспорт функции; конфликт контекста — `patch-conflict`, потеря экспорта —
    `invalid-patch`;
  - слой `overrides`: цель и `override.asset` переносятся (с учётом переименований
    слоя `assets`; `new` применяется после `overrides`, поэтому новый ассет из
    `new` для override недопустим); контракт override проверяется против контракта
    новой базовой функции (из `markup.functions[].contract` или выведенного из новой
    открытой логики); несовместимость — `contract-mismatch`, отсутствие ассета —
    `missing-target`;
  - `data`/`assets`/`bindings`/`hooks`: цели проверяются по правилам Builder
    (asset по ID/пути, scene/level/sprite/palette/track/sfx/patch, function/open,
    entity/data по ключу в gameplay-документе, ссылки bindings, asset хука с учётом
    переименований; hook также может ссылаться на новый ассет слоя `new`);
    отсутствие — `missing-target`;
  - явные `conflictPolicy.resolutions` обновляют `targetId` вслед за переносом
    (неоднозначное сопоставление одного старого targetId разным новым — конфликт
    `layer-conflict`); после remap план конфликтов пересчитывается, новые
    неразрешённые конфликты попадают в `conflicts` (`layer-conflict`), уже
    существовавшие до rebase — в `warnings`, разрешённые политикой — в `warnings`;
  - `new` — без проверок; отключённые слои и проигравшие конфликт изменения
    переносятся по возможности без блокировки;
  - `contentHash` слоёв/проекта пересчитывается (`sealProject`), в `warnings`
    добавляется `Rebased from base <old> to <new>` (и сводка конфликтов).
- `StudioProjectSession.rebase(newBase, options?)` автоматически передаёт
  текущую базу сессии как `previousBase` и обновляет сессию только при успехе.
- Автоматическое перебазирование при переизвлечении: `exportRemakePack` читает
  старую `base.json` до очистки каталога, передаёт её как `previousBase` и
  `newBaseDirAbs` в `rebaseProjectToBaseDetailed`; при конфликтах экспорт
  завершается ошибкой со списком конфликтов (файл проекта не повреждается),
  успешные патчи/переносы отражаются в `warnings`.

## CLI, Studio и экспорт

- `rebase-project <game> [--project <path>] [--dry-run] [--allow-conflicts]` —
  ручное перебазирование `extracted/<game>/remake/project.json` (или явного
  файла) на текущую `remake/base/base.json`; конфликты печатаются, без
  `--allow-conflicts` код выхода 1 и файл не меняется; `--dry-run` не пишет.
- `POST /studio/<game>/api/rebase` (`{ allowConflicts?, dryRun? }`) — то же из
  Studio: 200 с `report` и обновлённым снимком, 409 при конфликтах без
  `allowConflicts` (проект не меняется), `dryRun` не сохраняет файл.
- `remake`/`build-remake` автоматически перебазируют дефолтный `project.json`
  при изменении базы; явный несовместимый `--project` по-прежнему отклоняется.

## Ограничения

- Патч — это правка TS-текста ассета; Runtime не компилирует TS-логику через
  `eval` (как и открытая логика/overrides).
- Для `previousBase` нужна метадата предыдущей базы (объект Base Pack); в CLI
  она не хранится отдельно, поэтому перенос целей по старому имени/адресу
  работает при наличии `previousBase` (Studio-сессия, auto-rebase экспорта).
  Без `previousBase` переносятся только цели, найденные в новой базе по ID/имени/
  адресу.
- Если `newBaseDirAbs` не передан (или каталог не существует), патчи не
  переприменяются и не проверяются: отчёт помечает их `skipped`, в `warnings`
  пишется предупреждение.
- Автоперебазирование в `exportRemakePack` не перезаписывает новую `base.json` до
  успешного разрешения проекта и сборки: при конфликте на диске остаётся
  предыдущая `base.json`, поэтому повторный экспорт снова видит `previousBase` и
  не теряет перенос целей.
- Location-перенос diff ищет точное совпадение old-блока хунка в файле; при
  неоднозначности выбирает ближайшее к исходной строке; изменённые строки
  контекста требуют ручного разрешения (`patch-conflict`).
- Вставка без контекста (`oldCount === 0`, `@@ -a,0 +b,n @@`) при relocate
  небезопасна и даёт `patch-conflict` с явным сообщением; для неизменённой
  открытой логики применяется обычная строгая сборка.
- Конфликты не разрешаются автоматически (merge-стратегий нет): слой и change
  сохраняются в проекте, пользователь правит их вручную после `--allow-conflicts`
  / `onConflict: "keep"`.
- Тесты — `tests/patches-rebase.test.ts`, дополнения
  `tests/base-project-export.test.ts`/`tests/studio-ui.test.ts`.
