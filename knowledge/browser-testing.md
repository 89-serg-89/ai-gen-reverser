# Браузерный E2E продукта (этап 15.0a)

Dev-only проверка собранного продукта (`remake/web`, `dist/web`, Studio UI) в **настоящем браузере**.
Закрывает разрыв между `node:vm`-заглушкой `tests/helpers/headless-remake.ts` и реальным Chromium:
консольные ошибки, CSP, `unhandledrejection`, `__remakeDebug.*`, Canvas 2D и публикация Studio.

## Команды

```bash
npm run e2e:install   # dev-only: Chromium Playwright в gitignored workspace/browsers/
npm run test:e2e      # отдельный гейт: vitest + tests/browser-e2e.test.ts
```

- `npm test` намеренно **не** запускает `tests/browser-e2e.test.ts` (`vitest.config.ts` исключает файл) —
  быстрый прогон в Docker остаётся зелёным без браузера.
- `npm run test:e2e` использует `vitest.e2e.config.ts`. Если браузер не установлен, сценарии
  пропускаются через `describe.skipIf(!browserInfo.available)` (гейт зелёный, в выводе skip).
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

- `detectBrowser()` / `launchBrowser()` — проверка доступности и запуск headless Chromium.
- `openBrowserPage(browser)` — страница с единым сбором отчёта:
  `consoleErrors`, `consoleWarnings`, `pageErrors`, `unhandledRejections` (через
  `window.addEventListener('unhandledrejection')`), `securityPolicyViolations`
  (`securitypolicyviolation`), `failedRequests`, список `requests` (проверка, что нет
  внешних хостов кроме `127.0.0.1`).
- `waitForRemakeDebug()` / `waitForRemakeReady()` — ожидание `window.__remakeDebug` и
  завершения boot (включая headless-режим).
- `getRemakeDebugState(page)` — сериализованный снимок `__remakeDebug.*`: режим,
  `getHeadlessReport`, `getNativeState`, `getSnapshot`, статус/ошибка, события, аудио,
  моды, bindings/overrides.
- `getCanvasDigest(page)` — размеры Canvas 2D, число непустых/непрозрачных пикселей,
  число цветов и FNV-1a 64 по RGBA (только дайджест/метаданные, без байтов реальных ассетов).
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
   форму `data-edit-type="sprite-frame"` → revision меняется → `POST /studio/<game>/api/publish`
   (кнопка `form[data-publish-form]`), статус 200 и `output.url = /remake/<game>/` →
   открыть `/remake/<game>/` в том же браузере и увидеть изменение на Canvas
   (сдвиг спрайта по пикселям внутреннего кадра).

## API отладки рантайма

`packages/runtime/src/remake/main.ts` дополнительно экспортирует в `window.__remakeDebug`
`saveState()`/`loadState(input)` (сохранение/восстановление `GameRuntime` в браузере;
в headless-режиме — заглушки `null`/`false`).

## Ограничения

- Только headless Chromium (Playwright), без Firefox/WebKit и без WebGL-бэкенда.
- Реальное время `requestAnimationFrame`/фиксированного шага не побитово: сценарии
  проверяют инварианты/дайджесты в фиксированных точках, а не абсолютные тайминги кадров.
- Звук в браузере проверяется косвенно (нет ошибок/исключений, состояние `getAudioState`),
  не по PCM-выборке; аудио-эквивалентность остаётся в headless/Node-тестах.
- PNG-скриншоты в репозиторий не коммитятся и допустимы только для синтетической фикстуры;
  байты реальных ассетов/ROM в эталоны не попадают.
