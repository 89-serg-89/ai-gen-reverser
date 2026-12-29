# Security-аудит шага 16.1 — поток экранов (screen-flow)

- **Дата:** 2026-12-29
- **Вердикт:** **APPROVE**. Блокирующих уязвимостей (P0/P1) не найдено. Найдены только P2 (hardening/защита в глубину и пробелы негативных тестов), достижимых векторов эксплуатации из недоверенного ввода нет.
- **Диапазон:** рабочее дерево (uncommitted) относительно HEAD `c786c2a`.
- **Гейты:** полный набор не перезапускал — опираюсь на гейт-таблицу main-агента из `docs/process/dune-step-16.1-20261229.md` (`npm test` 1233 passed/17 skipped, `typecheck`, `build`, `check:boundaries` 14/14, `docs:check`, e2e 11/11, Dune screen-flow 6/6). `npm audit` не выполнялся: `package.json`/lock не менялись. Точечно: ручные негативные проверки zod-схем `screen-flow` (traversal в `id`/`asset`, `frames > 60000`, `options` не на `select`, 17 опций, 600 событий) — все отклонены.

## Область проверки

Шаг ROADMAP 16.1: конфиг/манифест `screen-flow` v1, захват `extractScreenFlow` + `extract-all`, перенос `screens.json` → сцены/`screenFlow` в Builder, фазы `select`/`briefing`/`victory`/`defeat`/`save-state` в Runtime, generic-адаптер + demo-скрипт, бюджеты web-сборки, Dune-конфиг, тесты/доки.

Ключевые файлы (прочитаны целиком/в затронутой части): `packages/contracts/src/screen-flow.ts`, `packages/contracts/src/remake-pack.ts`, `packages/contracts/src/remake-save-state.ts`, `packages/contracts/src/types.ts`, `services/extractor/src/core/screen-flow.ts`, `services/builder/src/remake-export.ts`, `services/builder/src/remake-build.ts`, `packages/runtime/src/remake/{game-runtime,main,overlay,pixel-font,game-adapter}.ts`, `services/studio/src/games/{generic,index}.ts`, `services/studio/src/{studio-headless,studio-workspace}.ts`, `src/index.ts` (ветка `extract-all`), `workspace/games-configs/dune.json`, `tests/screen-flow.test.ts`, `tests/remake-build.test.ts`, `vitest.config.ts`; доки: `docs/architecture.md`, `knowledge/browser-remake.md`, `knowledge/runtime-performance.md`, `docs/process/dune-step-16.1-20261229.md`, `docs/tech-debt.md`, `docs/history.md`, ROADMAP, `docs/cli.md`. Смежное: `packages/contracts/src/node/path-guard.ts`, `scripts/build-web.mjs` (встраивание бандла), `knowledge/legal-contour.md`.

## Находки

### P0

Нет.

### P1

Нет.

### P2

1. **`services/extractor/src/core/screen-flow.ts:90,108,144` — отсутствие самопроверки `outputDir` в библиотечной функции (hardening, CWE-22 defense-in-depth).**
   `extractScreenFlow` делает `fs.mkdirSync(options.outputDir, { recursive: true })` и `fs.writeFileSync(path.join(options.outputDir, ...))` без собственной проверки, что каталог внутри `workspace/extracted/` (в отличие от CLI-вызова). Сейчас единственный вызывающий — `src/index.ts` (`extract-all`), который получает каталог через `resolveExtractedOutputPath("extracted", game, "graphics", "screens")` (лексическая проверка + realpath/symlink), а `capture.id` ограничен `identifierSchema` и `options.game` валидируется `identifierSchema` в манифесте — достижимого вектора нет. Риск — будущие вызывающие (другой CLI/сервис), передающие внешний `outputDir`/`game` без guard. Фикс: проверять `options.outputDir` через `resolveExtractedOutputPath`-эквивалент (или задокументировать в JSDoc/тесте), либо принимать относительный путь `extracted/<game>/graphics/screens` и вычислять корень внутри.

2. **`services/extractor/src/core/screen-flow.ts:74-83` — нет бюджета времени/шагов на захват (hardening/DoS локального конфига).**
   `frames` до 60 000 и `maxSteps: 1_000_000_000` позволяют локальному `games-configs/*.json` (или ошибочному конфигу) занять CPU на длительное время (эмулятор с `exceptionMode: "vector"`, пошаговый). Конфиг — локальный доверенный ввод (`workspace/games-configs`), удалённого/веб-вектора нет; лимиты `frames`/`events`/`captures`/`options`/`width/height` в zod разумны. Фикс (по желанию): `maxSteps` пропорционально `frames * cyclesPerFrame` с запасом или опциональный таймаут/сигнал отмены.

3. **`services/builder/src/remake-export.ts:558-600` — `capture.sha256` из `screens.json` переносится в пак без пересчёта хеша скопированного PNG (hardening целостности метадаты).**
   Builder доверяет `sha256`/`width`/`height` из манифеста (валидируется формат `^[0-9a-f]{64}$` и диапазоны `8..1024`, но не сверяется с фактическими байтами PNG/размером). Это не пересекает границу безопасности (файл локальный в `extracted/<game>`, ассет всё равно копируется через `readExtractedSource` с realpath-проверкой), но метадата `capture` может не соответствовать содержимому. Фикс: пересчитывать `sha256`/`readPngSize` и добавлять warning при расхождении.

4. **Пробелы негативных тестов (test hardening):**
   - нет теста, что `screens.json`/`capture.asset` с `../`/абсолютным путём или symlink-PNG за пределами `extracted/` отклоняются/скипаются Builder'ом (проверка общая `readExtractedSource`, но регресс не закреплён);
   - нет теста отклонения traversal/недопустимого `id` в конфиге/манифесте `screen-flow` и превышения `frames`/`options`/`events` (проверено вручную, кода в тестах нет);
   - нет теста ранней остановки эмулятора (`stopReason !== "frame-limit"`/неотрендеренный кадр) — уже учтено в TD-122.

## Проверенный чек-лист

- **Пути и ФС:** `capture.id`/`option.id`/`sceneId`/`phase` — `identifierSchema` (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, без `/`, `\`, `..`-сегментов); манифест дополнительно требует `asset === graphics/screens/<id>.png` и регэксп `^graphics/screens/[A-Za-z0-9][A-Za-z0-9._-]*\.png$`. Builder читает исходник только через `readExtractedSource` (лексически внутри `extracted/<game>` + realpath внутри `extracted/`, symlink-побег → warning/skip) и пишет через `copyAsset` (`safeFileName`, `resolveSafeOutputPath`, `isInside`). CLI `extract-all` берёт каталог через `resolveExtractedOutputPath` (защита от symlink/junction). Сама `extractScreenFlow` не проверяет `outputDir` — см. P2-1 (вектора сейчас нет).
- **Инъекции команд:** новых `exec`/`execFile`/shell-строк нет; `extractScreenFlow` работает in-process через `runM68kEmulator`.
- **Веб/Studio:** новый пользовательский текст (scene `title`, `options[].label`, warnings) нигде не вставляется в HTML: заголовок — `textContent`, HUD/список опций рисуется Canvas-оверлеем встроенным пиксельным шрифтом (`overlay.ts`/`pixel-font.ts`, только `fillRect`, lookup через `Map`, неизвестные символы → fallback, `fillText` не используется); Studio-страницы новые поля не рендерят. CSP и Vite-сборка не менялись (`script-src 'self'`), `build-web.mjs` встраивает бандл как `export const bundle = <JSON.stringify>` в JS-модуль (не в HTML-скрипт), что безопасно к инъекции. Встраиваемые в data URL PNG — новый `kind: "screen"` ассет, без изменения механизма встраивания.
- **Исполнение недоверенного кода:** `eval`/`new Function` не добавлены; `vm`-песочница, хуки, Vite-плагин модов не менялись; `parseRemakePack` валидирует `screenFlow`/`options`/`capture` (уникальность шагов/фаз, совпадение `scene.kind` с фазой, существование `accept`/`back`-целей, `start` — `title`-шаг, `options` только на `select`, запрет на `native`); `screenFlow` не исполняется как код, только как данные переходов в `GameRuntime`.
- **Валидация и DoS:** все новые схемы на `z.strict()`; лимиты: `frames ≤ 60 000`, `events ≤ 512` (строго возрастающие уникальные кадры, кнопки без дублей), `captures ≤ 16` (уникальные `id`/`frame`/`kind`), `options ≤ 16` (уникальные `id`), `label ≤ 120`, `title ≤ 128`, `width/height ≤ 1024`, `steps ≤ 16`; `remake-save-state.selectedOptionIndex` 0..15; `screenOptions` индексация в Runtime защищена `% count`/optional chaining. `JSON.parse` `screens.json`/`pack.json` без лимита размера — локальные файлы `workspace/extracted/` (как и существующие манифесты; удалённого вектора нет). Прототип-поллюшена нет: `strict()`-объекты, `Map`/`Set` для id. ReDoS: регэкспы простые, без вложенных квантификаторов, ограничены `max`-длинами. Бюджеты web-сборки подняты (12/64 КиБ/10/8 МиБ) — это осознанное ослабление порога для local-build с native-ядром (документировано в `knowledge/runtime-performance.md`), сборка остаётся предупреждением, а не gate; публикуемая `remake-project` не затронута (без base-core).
- **LLM-границы:** шаг не добавляет LLM-вызовов; новые поля идут из конфига/манифеста/zod, не из ответа LLM.
- **Сеть, Docker, зависимости:** `package.json`/lock/`Dockerfile` не менялись; новых зависимостей нет; `pnpm/npm audit` не требуется; сетевых вызовов не добавлено.
- **Dev-only оракул:** `remakeScreenCaptureSchema.source` сужен до `literal("emulator")`, `reference` содержит только метадату (`frame`, `minMatchRatio`); сравнение с оракулом — только в `tests/screen-flow.test.ts` (`skipIf` без ROM/оракула, `RUN_DUNE_SCREEN_FLOW=1`), PNG/кадры оракула в пак и git не попадают; `screen-flow.ts` Extractor оракул не импортирует (только `runM68kEmulator`). Границы `extractor → {contracts, runtime}` соблюдены (`INPUT_BIT`, `cyclesPerFrameForRegion` — из runtime), `check:boundaries` зелёный.
- **Утечки и юридический периметр:** в диффе/отчёте шага нет ROM-байтов, PNG-байтов ассетов, golden-векторов, секретов/токенов, абсолютных пользовательских путей (в отчёте `dune-step-16.1` пути `workspace/...` относительные, SHA-256 ROM — метадата). Скриншоты/манифест пишутся в gitignored `workspace/extracted/`; новые сцены — производные ROM-ассеты в локальном паке, правовой контур (`build.json.legal`, `local-only` по умолчанию, `remake-project` проверяется на `base-core`/native-сцены) не изменён и не ослаблен.
- **Демо-скрипт/Studio headless:** `createGameDemoScript(pack)` добавляет ≤ `steps ≤ 16` пар кадров (≤ ~50 кадров), ограничен `clampFrames`; `pack` в `studio-headless`/`studio-workspace` — валидированный (`parseRemakePack`) пак.

## Пробелы тестов безопасности

- Нет негативных тестов `screen-flow` на traversal-`id`/`asset`, symlink-побег `screens.json` и PNG из `extracted/<game>/graphics/screens/`, превышение лимитов `frames`/`events`/`options` (сейчас покрываются только ручной проверкой zod и частично `tests/screen-flow.test.ts`).
- Нет теста, что Builder не доверяет `capture.sha256`/`width/height` при расхождении с PNG (если P2-3 будет закрыт).
- Нет теста ранней остановки эмулятора/неотрендеренного capture-кадра (TD-122).
- Нет теста, что `reference`-метадата не влечёт импорт/упаковку оракула в продукт (покрыто статически `source: literal("emulator")` и границами, но явного продуктового теста на отсутствие oracle-полей в паке нет).
