# Браузерный E2E продукта (этап 15.0a)

Dev-only проверка собранного продукта (`remake/web`, `dist/web`, Studio UI) в **настоящем браузере**.
Закрывает разрыв между `node:vm`-заглушкой `tests/helpers/headless-remake.ts` и реальным Chromium:
консольные ошибки, CSP, `unhandledrejection`, `__remakeDebug.*`, Canvas 2D и публикация Studio.

## Команды

```bash
npm run e2e:install   # dev-only: Chromium Playwright в gitignored workspace/browsers/
npm run test:e2e      # отдельный гейт: vitest + tests/browser-e2e.test.ts
```

- `npm test` намеренно **не** запускает `tests/browser-e2e.test.ts` и `tests/mcp-verify.test.ts`
  (`vitest.config.ts` исключает оба файла) — быстрый прогон в Docker остаётся зелёным без браузера.
- `npm run test:e2e` использует `vitest.e2e.config.ts` и запускает `tests/browser-e2e.test.ts` +
  `tests/mcp-verify.test.ts`. Если браузер не установлен, сценарии пропускаются через
  `describe.skipIf(!browserInfo.available)` (гейт зелёный, в выводе skip).
- Закрытие подэтапов, меняющих продуктовую оболочку/Studio UI, требует зелёных
  `npm test`, `npm run typecheck`, `npm run build` **и** `npm run test:e2e`.

## Dev-only границы

- Пакет `playwright-core` (Apache-2.0) — только `devDependencies` корня; **не** входит в
  `packages/*`/`services/*`, продукт, Remake Pack, Base Pack, `remake/web`, `dist/web`.
- Браузеры ставятся `scripts/fetch-browser.mjs` в gitignored `workspace/browsers/`
  (по образцу `workspace/oracle/`); можно задать `PLAYWRIGHT_BROWSERS_PATH`.
- `tests/boundaries.test.ts` (15.0a) статически запрещает импорт `playwright` /
  `playwright-core` / `@playwright/test` из `packages/*` и `services/*` и зависимости
  в их манифестах.
- В Docker образ браузеры не входят; при необходимости браузер ставится локально
  (`npm run e2e:install`), либо используется стандартный кэш Playwright машины.

## Общая обвязка (`scripts/browser-harness.mjs` + `scripts/browser-harness.d.mts`)

- `detectBrowser()` / `launchBrowser()` — проверка доступности и запуск headless Chromium
  (по умолчанию с `--autoplay-policy=no-user-gesture-required`, чтобы E2E без пользовательского
  жеста не получал ложное предупреждение Chromium о приостановленном `AudioContext`; реальное
  автовоспроизведение звука до жеста пользователя в продукте — вне периметра этого гейта,
  звук проверяется косвенно через отсутствие ошибок и `getAudioState`).
- `openBrowserPage(browser)` — страница с единым сбором отчёта:
  `consoleErrors`, `consoleWarnings`, `pageErrors`, `unhandledRejections` (через
  `window.addEventListener('unhandledrejection')`), `securityPolicyViolations`
  (`securitypolicyviolation`), `failedRequests`, список `requests` (проверка, что нет
  внешних хостов кроме `127.0.0.1`).
- `waitForRemakeDebug()` / `waitForRemakeReady()` — ожидание `window.__remakeDebug` и
  завершения boot (включая headless-режим).
- `getRemakeDebugState(page)` — сериализованный снимок `__remakeDebug.*`: режим,
  `getHeadlessReport`, `getNativeState`, `getSnapshot`, статус/ошибка, события, аудио,
  моды, bindings/overrides, кампания (`campaignState/campaignProgress/campaignMissions/`
  `campaignHud/openLogicState/lastLoadError` — этап 18.2).
- `getCanvasDigest(page)` — размеры Canvas 2D, число непустых/непрозрачных пикселей,
  число цветов и FNV-1a 64 по RGBA (только дайджест/метаданные, без байтов реальных ассетов).
  Чтение идёт через offscreen-копию с `willReadFrequently`, чтобы дайджест-проверки не
  порождали предупреждение Chromium о множественных `getImageData`.
- `takeElementScreenshot(page)` — PNG-скриншот элемента в памяти (допустим только для
  синтетической фикстуры; в git не сохраняется).
- `startStudioServer({ workspaceRoot, extractedRoot, publishService })` — HTTP-сервер
  Studio на эфемерном порту `127.0.0.1` (порт `0`); `publishService: true` подключает
  встроенный сервис публикации/экспорта поверх собранного Builder (аналог CLI `web`).
- `startStaticServer({ rootDir })` — localhost-сервер для статического артефакта
  (например, `dist/web`-оболочки) с той же CSP, что у `/remake/<game>/`.
- `createDefaultPublishService()` — `buildRemakeWeb` + `exportProject` для сквозного
  сценария Studio.

Все сценарии 15.0a используют синтетическую фикстуру (`tests/helpers/remake-fixture.ts`)
и синтетический ROM/`exact-core` (без реальных ROM и ассетов Dune). Реальный Dune
проверяется локально по извлечённому паку; в эталоны попадают только дайджесты/метаданные.

## Сценарии (`tests/browser-e2e.test.ts`)

1. **Загрузка и Canvas.** Собранный `remake/web` на `/remake/<game>/` (Studio-сервер с CSP)
   и `dist/web`-оболочка, собранная `scripts/build-web.mjs` (`REMAKE_OUT_DIR` для
   синтетической фикстуры), поднимаются без ошибок консоли/CSP/`unhandledrejection`;
   Canvas 2D непустой, PNG-скриншот синтетики содержит ненулевые пиксели.
2. **Перекрёстная сверка `?headless=1&frames=N`.** В реальном браузере
   `__remakeDebug.getHeadlessReport()` сравнивается с независимым запуском
   `runNativeHeadless` в Node (frames/steps/cycles/halted/stopReason/interrupts/exceptions
   и `final` SHA-256) — не самопроверка браузера.
3. **Режимы, ввод, save/load, demo.** `?mode=fidelity` даёт кадр точной копии (красный
   backdrop синтетического ROM), кнопка `#mode-button` переключает `fidelity`/`remake`;
   клавиатура (`Enter` → уровень, `ArrowRight` → движение и статус `Input: right`);
   `saveState()`/`loadState()` через `__remakeDebug` (JSON round-trip совпадает);
   `?demo=1` сам переходит в уровень.
4. **Сквозной Studio.** Открыть `/studio/<game>/` в браузере, изменить кадры спрайта через
   форму `data-edit-type="sprite-frame"` → revision меняется → выбрать правовой режим
   `select[name="mode"]` (`own-rom-build` в e2e-сценарии; `remake-project` по умолчанию) →
   `POST /studio/<game>/api/publish` (кнопка `form[data-publish-form]`), статус 200,
   `output.url = /remake/<game>/` и `output.legal` соответствует выбранному режиму →
   открыть `/remake/<game>/` в том же браузере и увидеть изменение на Canvas
   (сдвиг спрайта по пикселям внутреннего кадра).
5. **Кампания целиком (этап 18.2).** Синтетический workspace с `game-model` кампании
   (`buildSyntheticCampaignModel`: 2 дома, 3 миссии, достижимые цели) и **без** `core/`/native-сцены
   собирается с `publication: "remake-project"`. Проверяются: правовой контур (`publishable`,
   `containsRomImage: false`, `nativeScenes: 0`, без `embedded.baseCore`), диспетчер функций
   (`published-remake`, `ok`, без `native`/`unresolved`), бюджеты (`withinBudget`, `violations: []`,
   фактические размеры совпадают с `runtime`/`index`), `warnings: []`. Затем в Chromium
   клавиатурой (`Enter`/`ArrowDown`) проходится титул → меню → выбор (закрытая миссия не
   выбирается) → брифинг → миссия 1 → победа → брифинг миссии 2 → победа → финал; проверяются
   прогресс по домам, финальный HUD (`getCampaignHud`), события фаз/`missionComplete`/`finale`,
   save/load кампании (`engine: "open-logic"`, негатив чужой игры через `getLastLoadError`),
   выход из финала с сохранением прогресса, независимость второго дома и **ноль**
   `consoleErrors`/`consoleWarnings`/`pageErrors`/`unhandledRejections`/CSP/неудачных запросов.
6. **Один проект Studio: графика + тексты + логика → предпросмотр → publish → игра (этап 19.1).**
   Синтетический workspace с `game-model` кампании и сценарием `remake.openLogic`
   (`mission1-auto-victory`: старт в `level`, победа при `credits >= 10`). В одном проекте
   Studio UI через формы `data-edit-type` правятся три измерения: текст `text-value`
   («DUNE» → «DUNE DUNE»), цвет палитры уровня `level-palette-color` (index 1 → `#ff00ff`)
   и цель миссии `logic-objective-amount` (10 → 50). До публикации проверяется предпросмотр
   каждого измерения: PNG `preview/text/<id>.png` расширяется, PNG `preview/level/<id>.png`
   меняет >100 пикселей и содержит новый цвет, `POST /studio/<game>/api/logic-regression`
   и ответ `/api/edit` возвращают `regression` (`beforePassed: true`, `afterPassed: false`,
   `afterMismatches` не пуст), а `GET /api/state` показывает все три правки в
   `tree.data.texts`/`tree.data.levels`/`logic.missions` и слои `data`+`patches` без
   конфликтов и ошибок аудита пака. Затем `form[data-publish-form]` публикует по умолчанию
   `remake-project` (`output.url = /remake/<game>/`, `output.legal` — publishable, бюджеты
   в норме), и в том же браузере `/remake/<game>/` играет изменённую игру: на титуле виден
   новый текст, на уровне — цвет `#ff00ff` и кампания **не** уходит в победу на первом
   кадре (фаза `level`, HUD-цель `pending`, `[ ] Mission 1 goal`), ввод `ArrowRight`
   двигает курсор открытой логики; ноль ошибок/предупреждений консоли и чистый отчёт.
   Изменённая игра запускается в том же браузере после одной публикации, без отдельных
   сборок для каждого измерения.
7. **Пользовательские сценарии правок без кода (этап 19.2).** Два сценария на синтетическом
   workspace с `publication: "remake-project"`:
   - **Спрайты, палитры и тайлы.** В Studio UI правятся кадр спрайта `missile` (origin 8 → 0,
     слой `assets`), цвет палитры сцены `title` (`#ffffff` → `#00ff00`, слой `data`, PNG
     `preview/palette/title.png`), палитра уровня (`#ff00ff`), пиксель тайла 0 и ячейка карты
     (слой `data`, PNG `preview/level/arena.png` меняет >100 пикселей и содержит `#ff00ff`).
     `GET /api/state` показывает правки в `tree.data`, слои `assets`+`data` без конфликтов и
     с прошедшим аудитом; после формы публикации пак `remake/pack.json` содержит новую палитру,
     а в `/remake/<game>/` сдвинутый спрайт виден на титуле, на уровне есть пиксели `#ff00ff`;
     ноль ошибок/предупреждений консоли.
   - **Правила и скрипты логики.** Синтетическая модель кампании с миссионным скриптом
     `opening` (`time atMs=0`: `setVariable stage=1`, `message`) и сценарием `mission1-auto-victory`.
     Формами `logic-condition-number` правило поражения `timeElapsed` меняется 600000 → 2 мс,
     формами `logic-script-value` — значение `setVariable` 1 → 7 и текст `message` →
     «Edited script line». Авторегрессия и `/api/logic-regression` фиксируют `regression`
     (`beforePassed: true`, `afterPassed: false`, непустой `afterMismatches`); `/api/state`
     показывает правки в `logic.missions`, слой `patches` без конфликтов и с прошедшим аудитом.
     После публикации одной кнопкой игра на уровне уходит в `defeat` по новому правилу,
     а `getOpenLogicState` содержит `variables.stage=7` и сообщение «Edited script line»;
     прогресс дома не засчитан, ноль ошибок/предупреждений консоли и чистый отчёт.

## API отладки рантайма

`packages/runtime/src/remake/main.ts` дополнительно экспортирует в `window.__remakeDebug`
`saveState()`/`loadState(input)` (сохранение/восстановление `GameRuntime` в браузере;
в headless-режиме — заглушки `null`/`false`).

## MCP-сервер верификации (этап 15.0b)

Dev-only `scripts/mcp-browser.mjs` на `@modelcontextprotocol/sdk` (только `devDependencies` корня;
пакет не входит в `packages/*`/`services/*`, продукт, Remake Pack, Base Pack, `remake/web`, `dist/web`).
Подключается в `opencode.json` как локальный MCP-сервер `browser-verify`
(`node scripts/mcp-browser.mjs`, транспорт stdio) и даёт агенту семантические инструменты поверх
обвязки 15.0a и `__remakeDebug.*`. Generic Playwright MCP можно использовать рядом.

### Инструменты

| Инструмент | Параметры | Назначение |
| --- | --- | --- |
| `serve_build` | `target?` (`remake-web` / `studio` / `dist-web`), `game?`, `path?` | Эфемерный `127.0.0.1`-сервер: `workspace/extracted/<game>/remake/web`, Studio с publish-сервисом для игры, фиксированный `dist/web` или каталог внутри `workspace/extracted` (`path`). Предыдущий сервер/страница закрываются |
| `close` | `target?` (`all` / `page` / `browser` / `server`) | Закрыть страницу/браузер/сервер, поднятые MCP |
| `open` | `game?`, `mode?` (`remake`/`fidelity`), `demo?`, `headless?`, `frames?`, `audio?`, `url?` | Открыть страницу сборки с `?mode=fidelity`, `?demo=1`, `?headless=1&frames=N`; `url` допустим только для собственного localhost-сервера и ожидаемого пути |
| `report` | — | `__remakeDebug` снимок (`getHeadlessReport`/`getMode`/`getNativeState`/`getAudioState`/`getSnapshot`/status/error), ошибки консоли/страницы/CSP/`unhandledrejection`, дайджест Canvas, флаг `clean` |
| `frame_digest` | `game?`, `frames?`, `audio?` | Открывает `?headless=1&frames=N` в реальном браузере и независимо запускает `runNativeHeadless` в Node по `workspace/extracted/<game>/core/exact-core.json` + `remake/pack.json`; сверяет counters/final/audio и возвращает `mismatches` |
| `screenshot` | `path?`, `selector?` | PNG элемента (`#screen` по умолчанию) в `workspace/` (по умолчанию `workspace/extracted/mcp-screenshots/…png`); только относительный путь внутри workspace, без symlink-побега |
| `input` | `buttons[]`, `frames?`, `source?` (`keyboard`/`gamepad`) | Удерживает логические кнопки (`up/down/left/right/a/b/c/start/x/y/z/mode`) N фиксированных кадров клавиатурой или виртуальным стандартным геймпадом; возвращает снимок/статус на момент удержания |
| `publish` | `game`, `edit` (схема `StudioEdit`), `mode?` (`remake-project`/`own-rom-build`, по умолчанию `remake-project`), `probePixels?` | В Studio-сервере: снимок Canvas → `POST /studio/<game>/api/edit` → `POST /studio/<game>/api/publish` (с выбранным правовым `mode`) → перезагрузка `/remake/<game>/` → проверка изменения (пробы пикселей или дайджест), revision и `publish.legal` |

### Безопасность

- Только `127.0.0.1`-серверы, поднятые самим MCP (порт 0); никаких произвольных URL —
  `open.url` отклоняется, если это не origin активного сервера и не ожидаемый путь.
- Только `workspace/` (через `WORKSPACE_PATH` или `./workspace`) и `realpath`/symlink-проверки:
  `game` — безопасный идентификатор, `serve_build.path` и `screenshot.path` — относительные пути
  внутри `workspace/extracted`/`workspace`, `screenshot` проверяет предков на symlink-побег.
- `dist/web` — единственный фиксированный артефакт вне workspace (без пользовательского пути).
- Рамка файла `core/` в `frame_digest` проверяется по `exact-core.json` и остаётся внутри
  `workspace/extracted/<game>/core`.
- `scripts/mcp-browser.mjs` — автономный dev-скрипт и не компилируется в пакеты, поэтому
  path-guard в нём реализован локально с теми же правилами, что `contracts/src/node/path-guard.ts`
  (`isInside` + `realpath`/symlink-проверки, `WORKSPACE_PATH` или `./workspace`), без импорта
  скомпилированных пакетов до `npm run build`.

### Результаты MCP — не гейт

Инструменты MCP предназначены для агентской проверки в ходе работы; результаты MCP не заменяют
гейты. Закрытие подэтапа всё равно требует зелёных `npm test` + `npm run typecheck` +
`npm run build` + `npm run test:e2e`. Тесты `tests/mcp-verify.test.ts` входят в `npm run test:e2e`
(не в быстрый `npm test`): список тулов/схемы/отказы на чужие URL и пути (без браузера) и
браузерные сценарии (`describe.skipIf(!browserInfo.available)`).

## Ограничения

- Только headless Chromium (Playwright), без Firefox/WebKit и без WebGL-бэкенда.
- Реальное время `requestAnimationFrame`/фиксированного шага не побитово: сценарии
  проверяют инварианты/дайджесты в фиксированных точках, а не абсолютные тайминги кадров.
- Звук в браузере проверяется косвенно (нет ошибок/исключений, состояние `getAudioState`),
  не по PCM-выборке; аудио-эквивалентность остаётся в headless/Node-тестах.
- PNG-скриншоты в репозиторий не коммитятся и допустимы только для синтетической фикстуры;
  байты реальных ассетов/ROM в эталоны не попадают.
