# Security-отчёт: шаг ROADMAP 18.2 (сквозной браузерный E2E кампании)

## Вердикт

Блокирующих уязвимостей (P0/P1) и новых P2 в коде шага не найдено. Шаг почти целиком тестово-документационный: меняются E2E-сценарий в Chromium на синтетической модели (`tests/browser-e2e.test.ts`, `tests/helpers/synthetic-remake-workspace.ts`, `tests/campaign.test.ts`), dev-only обвязка `scripts/browser-harness.mjs` (в продукт/Remake Pack не входит) и две минимальные правки рантайма (`campaign.ts` — сохранение авторитетного `previousInputMask` в `saveState()`, `main.ts` — read-only геттер `getCampaignHud` в `window.__remakeDebug`). Новых зависимостей, сетевых/ФС-поверхностей, путей исполнения недоверенного кода, HTML/DOM-вставок и секретов в диффе нет. `security` может быть закрыт без правок.

## Область проверки

- **Шаг:** ROADMAP 18.2 — сквозной браузерный E2E кампании (титул → меню → все миссии → финал без ROM/точного ядра; бюджеты сборки, ноль ошибок/предупреждений).
- **Диапазон ревизий:** рабочее дерево относительно HEAD `687704d` (step 18.1), 12 изменённых файлов:
  - код рантайма: `packages/runtime/src/remake/campaign.ts`, `packages/runtime/src/remake/main.ts`;
  - dev-обвязка: `scripts/browser-harness.mjs`, `scripts/browser-harness.d.mts`;
  - тесты/фикстуры: `tests/browser-e2e.test.ts`, `tests/campaign.test.ts`, `tests/helpers/synthetic-remake-workspace.ts`;
  - доки: `ROADMAP.md`, `docs/architecture.md`, `docs/tech-debt.md` (TD-148), `knowledge/browser-testing.md`, `knowledge/open-logic.md`.
- **Прочитанные инварианты/окружение:** `AGENTS.md`, `docs/architecture.md` («Инварианты и безопасность»), полные изменённые файлы, `packages/contracts/src/remake-save-state.ts` (валидация `remakeCampaignSaveStateSchema`), `packages/contracts/src/open-logic.ts` (`openLogicSessionStateSchema`, `previousInputMask`), `scripts/browser-harness.mjs` (запуск браузера, `openBrowserPage`, `getRemakeDebugState`, `getCanvasDigest`), `packages/runtime/src/remake/main.ts` (`__remakeDebug`).
- **Гейты:** взята таблица reviewer из ответа (P0/P1 нет; `npm test` 1360 passed/20 skipped, `typecheck`, `build`, `check:boundaries` 14/14, `docs:check`, `test:e2e` 13 passed; после P2-правок повторно зелёные `typecheck`/`build`/`campaign.test.ts` (17)/`test:e2e` (13)). Полный набор не перезапускался. `npm audit` не запускался — `package.json`/lock-файл не менялись (новых зависимостей нет). Точечные проверки: анализ потока данных и grep по диффу на абсолютные пути, секреты, `eval`/`new Function`/`innerHTML`/`unsafe-*` — совпадений нет (кроме контекстно-безопасных имён в тестах/доках).

## Находки

### P0/P1

Нет.

### P2

Нет новых блокирующих/реестровых P2.

**Nit (не блокирует, в реестр не требует):** `scripts/browser-harness.mjs:95` — флаг `--autoplay-policy=no-user-gesture-required` добавляется безусловно для всех вызовов `launchBrowser()` (не только кампанийного сценария), тогда как `knowledge/browser-testing.md` формулирует его как значение «по умолчанию» (опции отключения нет). Это dev-only обвязка E2E, влияет только на жёсткость тестового периметра (не на продукт), ослабление уже задокументировано и принято reviewer. Если понадобится проверять в E2E штатное поведение автовоспроизведения без жеста/разрешения — стоит дать опцию `options.autoplayPolicy` или ставить флаг только в кампанийном сценарии.

## Проверенный чек-лист

- **Пути и ФС:** изменений ФС-логики продукта нет. `tests/helpers/synthetic-remake-workspace.ts` пишет синтетическую `game_model.json` в tmp-workspace (`writeExtracted`/`makeTmpWorkspace`), без пользовательского ввода и без выхода за пределы временного каталога. `startStaticServer` (harness) не менялся; новый тест использует уже существующий сервер над `campaignBuild.absoluteOutputDir`. — чисто.
- **Инъекции команд:** нет новых `exec*`/shell-вызовов; `spawnSync` в E2E-файле не изменялся. — не применимо/чисто.
- **Веб/Studio:** новых серверных маршрутов, HTML-рендера и CSP-исключений нет. `__remakeDebug` остаётся read-only отладочным API страницы (как в 18.1); новый `getCampaignHud()` возвращает уже санитизированные строки HUD (`sanitizeLine` в `campaign.hud()`, `lines.slice(0, 64)`), без путей/секретов и без вставки в DOM через созданный шагом код. `getLastLoadError` отдаёт текст ошибки валидации сейва в debug-API (существующее поведение 18.1/TD-50), утечки абсолютных путей нет (сообщения формируются из значений полей сейва/модели). — чисто.
- **Исполнение недоверенного кода:** `eval`/`new Function`/vm не добавлены; `campaign.saveState()` только подменяет одно поле объекта сессии (`previousInputMask`) и прогоняет результат через `validateRemakeCampaignSaveState` (zod `safeParse`, strict-схема `openLogicSessionStateSchema`, `previousInputMask: int 0..0xff`). Значение поля в рантайме всегда маскируется `& 0xff` в `step()`, сбрасывается в `reset()` и валидируется при `loadState()`, поэтому запись не может выйти за границы схемы или обойти проверки `loadState` (проверка `game`, финала, миссии/блока прогресса и атомарный импорт сессии не тронуты). — чисто.
- **Валидация и DoS:** новых схем/парсеров нет; синтетическая модель проходит `parseGameModel`; тестовые таймауты (`waitForFunction` 10–15 с) ограничены. — не применимо/чисто.
- **LLM-границы:** LLM в шаге не задействован. — не применимо.
- **Сеть, Docker, зависимости:** новых зависимостей/изменений lock-файла/Dockerfile нет; `playwright-core` остаётся dev-only; оракул не затронут; тестовый сервер слушает localhost (не менялся). Флаг авто-политики Chromium относится только к headless-браузеру E2E, в продукт не попадает. — чисто.
- **Утечки и юридический периметр:** в диффе нет ROM, байтов реальных ассетов, `workspace/extracted/`, golden-байтов, ключей/токенов и абсолютных пользовательских путей; фикстура — синтетическая (`buildSyntheticCampaignModel`, `buildSyntheticRemakeFixture`); E2E-проверки явно фиксируют правовой контур `remake-project`/`publishable` (`containsRomImage: false`, `containsRecompiledCore: false`, `nativeScenes: 0`, `embedded.baseCore` отсутствует). — чисто.
- **Границы пакетов:** изменённые модули не нарушают граф импортов (`check:boundaries` 14/14 по таблице reviewer). — чисто.

## Пробелы тестов безопасности

- Нет негативного теста `saveState()`/`loadState()` на `previousInputMask` вне диапазона 0..0xff (покрытие обеспечивается схемой `openLogicSessionStateSchema`; в `open-logic`-тестах схемы/валидации сейва это уже проверяется косвенно, отдельный кейс не обязателен).
- В E2E не проверяется потеря права загрузки при подмене `progress`/`finale` в валидном по схеме сейве сверх уже покрытых проверок `loadState` (юнит-тесты `tests/campaign.test.ts` покрывают чужую игру, невалидный прогресс и залоченную миссию; новых векторов шаг не добавляет).
- E2E-периметр осознанно не проверяет штатную автовоспроизводимость звука до жеста пользователя (зафиксировано в `knowledge/browser-testing.md`; продуктовый риск вне шага).
