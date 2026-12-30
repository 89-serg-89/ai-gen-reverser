# Studio UI: редакторы слоёв, предпросмотр и регрессии (этап 13.4)

Веб-интерфейс Studio (`web` → `/studio/<game>/`) позволяет дорабатывать игру
поверх неизменяемой Base Pack: править палитры, спрайты, уровни и звук,
инспектировать сущности, смотреть timeline трасс и diff кадров, видеть
конфликты/регрессии и получить живой предпросмотр с hot reload.

## Маршруты

| Маршрут | Назначение |
| --- | --- |
| `GET /studio/` | индекс игр с Base Pack / Project / web-сборкой |
| `GET /studio/<game>/` | страница Studio UI (все панели, серверный HTML) |
| `GET /studio/studio-client.js` | внешний self-скрипт (без `eval`/inline), CSP `script-src 'self'` |
| `GET /studio/<game>/api/state` | снимок `StudioWorkspaceSnapshot` (JSON) |
| `GET /studio/<game>/api/revision` | лёгкий revision для hot reload (совпадает с `state.revision`) |
| `POST /studio/<game>/api/edit` | применение `StudioEdit`, сохранение `remake/project.json` |
| `POST /studio/<game>/api/rebase` | перебазирование проекта на текущую Base Pack (`{ allowConflicts?, dryRun? }` → `report` + state; конфликты без `allowConflicts` → 409) |
| `POST /studio/<game>/api/logic-regression` | регрессия открытой логики «до/после» по сценариям Base Pack (`{ scenarioIds? }` → `report` `open-logic-regression` v1; 17.6, `knowledge/studio-logic.md`) |
| `GET /studio/<game>/api/diff?left=&right=` | diff двух PNG-кадров (JSON + data URL) |
| `GET /studio/<game>/preview/level/<id>.png` | PNG предпросмотра уровня из текущего Project |
| `GET /studio/<game>/preview/palette/<id>.png` | PNG-полоса свотчей палитры |
| `GET /studio/<game>/preview/text/<id>.png` | PNG-превью строки `texts[]` шрифтом игры (16.2) |

Все страницы Studio получают CSP
`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self';
connect-src 'self'; frame-src 'self'; media-src 'self' data:; base-uri 'none'; form-action 'self'`
(без `unsafe-eval`/`unsafe-inline` для скриптов). Статическая сборка `/remake/<game>/` отдаётся с
`X-Frame-Options: SAMEORIGIN` и `frame-ancestors 'self'` (iframe предпросмотра Studio).
Пути ограничены `workspace/extracted/` и проверяются на traversal/symlink.
`POST /api/edit` требует `Content-Type: application/json`, ограничивает размер тела,
отклоняет cross-origin `Origin` и доступен только методом POST (остальные — 405 с `Allow`).

## Данные снимка (`StudioWorkspaceSnapshot`, schemaVersion 1)

- `tree.scenes`: сцены Remake Pack (`id`, `kind`, `title`, `levelId`, `paletteId`, `music`,
  `spriteCount`, `backgroundAsset`).
- `tree.assets`: ассеты Remake Pack (`path`, `kind`, `mediaType`, `bytes`, `sha256`, `url`).
- `logic` (17.6): сводка игровой модели (`missions` с переменными/целями/условиями/скриптами, `resources`, `units`, `buildings`), `openFunctions` для `overrides`, `scenarios` из `BasePack.openLogic.scenarios` и текущие `overrides` preview-пака (`knowledge/studio-logic.md`).
- `tree.data`: `palettes` (линии цветов + `previewUrl`), `fonts` (шрифты игры:
  метаданные и ассет), `texts` (`id`, `address?`, `text`, `previewUrl`),
  `sprites` (поля и разобранный атлас: кадры/анимации), `levels` (метаданные
  JSON-уровня, слои со словами при сумме ≤ 50000 слов, палитра/циклы/spawn/
  collision, `previewUrl`), `sound`
  (`tracks`/`sfx`/`patches`/`soundBank`), `gameplay` (сущности, размещения, правила,
  таблицы, entryPoints, переменные), `logic` (функции разметки/open/program).
- `entities`: инспектор сущностей — разметка `markup.entities`, при её отсутствии
  сущности `gameplay.entities`; собирает статистику, размещения, ссылки сцен,
  привязки (включая `memory` с `role`/`access`/`address`), `resolvedSpriteId`.
- `timeline`: трассы Base Pack (`trace.script` → сегменты с накопленными кадрами и
  битами кнопок 3/6), демо-прогон `GameRuntime` (`createGameSlice` +
  `createGameDemoScript`, события/фазы как milestones, до 1200 кадров), события и
  хуки разметки.
- `conflicts`: `resolveProjectPlan` проекта — слои, конфликты, неразрешённые, skipped,
  `baseCompatible`/`baseErrors` (`checkProjectBase` против текущей Base Pack).
- `regressions`: `project:open` (fail при base mismatch → нужен rebase), `project:parse`,
  `plan:layer-conflicts`, проверки паспорта качества, `pack:audit` (`auditRemakePack`
  по preview-паку), предупреждения preview, `manifest:status`, статус/бюджеты
  `remake/web/build.json`.
- `preview`: web-сборка и бюджеты, URL предпросмотров, PNG-кандидаты для diff
  (`frames`/`assets`), адреса hot reload (`pollUrl`, `stateUrl`, `editUrl`, `intervalMs`).
- `revision`: SHA-256 от `base.contentHash`, `project.contentHash` (или invalid),
  присутствия/`packSha256`/mtime/size web-сборки; `/api/revision` считает тот же
  revision лёгким чтением файлов.

## Редакторы и слои Project

Все правки идут через `StudioEdit` (zod) и `applyStudioEdit`: создают/обновляют
change в слое Project (`layer:studio-*`), пересчитывают `contentHash` через
`StudioProjectSession`, сохраняют `remake/project.json` атомарной записью.
Base Pack и его `assets/` не изменяются.

| Редактор | `StudioEdit.type` | Слой / цель Project |
| --- | --- | --- |
| Палитра | `palette-color` | `data`: `palette:<id>`, path `lines.<line>.<index>` |
| Спрайт (свойства) | `sprite-properties` | `data`: `sprite:<id>`, поля `paletteId`/`width`/`height`/`animations` |
| Спрайт (кадр атласа) | `sprite-frame` | `assets`: `replace` JSON-метаданных атласа (`dataBase64` + sha256) |
| Спрайт (анимация) | `sprite-animation-duration` | `assets`: `replace` JSON-метаданных атласа |
| Уровень (тайл) | `level-cell` | `data`: `level:<id>`, path `layers.<n>.words.<index>` |
| Уровень (палитра) | `level-palette-color` | `data`: `level:<id>`, path `paletteLines.<line>.<index>` |
| Уровень (spawn) | `level-spawn` | `data`: `level:<id>`, `patch` `{spawn:{x,y}}` |
| Звук (трек) | `track-title` / `track-loop` / `track-duration` | `data`: `track:<id>`, поля `title`/`loop`/`durationSeconds` (пусто → delete) |
| Текст (16.2) | `text-value` | `data`: `text:<id>`, path `text` (строка таблицы `texts[]`) |
| Логика (17.6) | `logic-mission-variable` / `logic-objective-amount` / `logic-condition-number` / `logic-resource` / `logic-type-stat` / `logic-script-value` | `patches`: `layer:studio-logic-patch`, автоматический unified diff `asset:<game-model>` |
| Override функции (17.6) | `logic-override-set` / `logic-override-remove` | `overrides`: `layer:studio-logic-override` (`code`, контракт из базы) |

`change.id` детерминирован от типа/цели/пути; повторная правка того же поля
заменяет change, разные поля накапливаются. `sprite-frame`/`sprite-animation-duration`
валидируют атлас (`spriteAtlasSchema`) и границы изображения (`x/y ≥ 0`).
`level-cell` проверяет границы слоя. До сохранения выполняется сухой прогон
`applyStudioProjectPreview` + `parseRemakePack`: правка, ломающая пак (неизвестная
палитра спрайта, удалённая анимация, на которую ссылается сцена, битый уровень/
атлас), отклоняется `StudioEditError` (400) и `project.json` не меняется.
Невалидный `StudioEdit`/отсутствующая цель → 400, конфликт слоёв → 400, невалидный
`project.json` → 409 (редактор не перезаписывает повреждённый проект), несовместимый
с базой проект → 400 (нужен rebase; предпросмотр при этом показывает базу).

## Предпросмотр и hot reload

`services/studio/src/studio-preview.ts` проецирует Project на копию Base Pack для
предпросмотра (не финальная сборка — её делает Builder): применяет включённые слои
`assets` (`replace`/`remove` байтов), `data` (`set`/`patch`/`delete` для
`palette`/`sprite`/`scene`/`level`/`tileset`/`track`/`sfx`/`patch`; `level` меняет
JSON-ассет уровня), `bindings`, `overrides` (замена TS-ассета с проверкой экспорта
функции) и `patches` (TS/diff/text правки открытой логики с проверкой экспорта
функции; ошибка патча — `StudioPreviewError`). Неподдерживаемые слои (`hooks`/`new`)
в предпросмотре не применяются и попадают в `warnings`.
`POST /api/rebase` переносит проект на текущую базу через `rebaseProjectToBaseDetailed`
(подробности — `knowledge/patches-rebase.md`).

- `studio-client.js` опрашивает `/api/revision` каждые `intervalMs`; при смене
  revision обновляет `img[data-hot-preview]` (cache-bust `?rev=`), перезагружает
  `iframe[data-preview-frame]` и бейджи revision без перезагрузки страницы.
- Сохранение формы (`form[data-edit-type]`) POST-ит `StudioEdit` в `/api/edit`; после
  ответа применяет новый revision к предпросмотрам; статус/ошибка в `[data-studio-status]`.
- `iframe` указывает на статическую сборку `/remake/<game>/`; правки Project в ней
  появятся после `build-remake`, но PNG-предпросмотры уровней/палитр и hot reload
  обновляются сразу по текущему Project.

## Diff кадров (`png.ts`)

- `decodePng` — нечересстрочный PNG 8 бит/канал (grayscale/RGB/gray+alpha/RGBA),
  фильтры 0–4; `encodePngRgba` — RGBA 8 бит (zlib deflate, фильтр 0). Лимиты:
  кадр ≤ 4096×4096 и ≤ 16 Мп, `inflateSync` с `maxOutputLength` (защита от zip-бомбы).
- `diffRgbaFrames`/`diffPngBuffers` возвращают `equal`, `dimensionMismatch`, размеры,
  `differingPixels`/`differingRatio`, `maxChannelDelta`, `meanChannelDelta`, `bbox`
  и diff-PNG (изменённые пиксели — красно-розовые, совпавшие — приглушённый серый).
- UI-форма `GET /studio/<game>/?left=<rel>&right=<rel>` (серверный рендер) и
  `GET /api/diff` (JSON с `stats`/`diffDataUrl`/`leftDataUrl`/`rightDataUrl`);
  пути — только внутри каталога игры, не-PNG/битый PNG → 422.

## Ограничения

- Studio UI не вызывает Builder и не собирает финальный Remake Pack; правки
  сохраняются в `project.json`, сборка — отдельной командой `build-remake`.
- Предпросмотр применяет `assets`/`data`/`bindings`/`overrides`/`patches`; `hooks`/
  `new` учитываются при финальной сборке и видны в панелях конфликтов/слоёв.
  Правки логики и регрессия «до/после» — `knowledge/studio-logic.md`.
- Timeline демо-прогона ограничен 1200 кадрами; шоты не попадают в milestones
  (массовые события), milestones ограничены 200.
- PNG-кодек поддерживает только 8-битные нечересстрочные PNG ≤ 4096×4096 без
  палитровых `colorType=3`; такие файлы в diff вернут 422.
- Клиентский скрипт — доверенный код страницы Studio (same-origin), но не использует
  `eval`/inline и не получает внешние URL; сеть — только same-origin `fetch`.
- Регрессии — эвристики/аудит (`auditRemakePack`, качество Base Pack, бюджеты web)
  и регрессия открытой логики «до/после» (`knowledge/studio-logic.md`);
  полноценные регрессионные прогоны по трассам — будущие этапы.
- Сквозной проект Studio (графика + тексты + логика в одном `Project` → предпросмотр PNG/
  регрессии → `publish` → изменённая игра в браузере) закреплён E2E-сценарием 19.1, а
  пользовательские сценарии правок без кода (тексты, спрайты/палитры/тайлы, правила и
  скрипты) — сценариями 19.1–19.2 — см. `knowledge/browser-testing.md` и руководство в
  `README.md` («Правка ремейка без кода (Studio)»).
