# Security-отчёт: шаг ROADMAP 19.1 (один проект Studio: графика + тексты + логика → предпросмотр → publish → игра)

## Вердикт

Блокирующих уязвимостей (P0/P1) и требующих реестра P2 в коде шага не найдено. Шаг полностью тестово-документационный: прод-код не меняется, дифф состоит из нового E2E-сценария в Chromium (`tests/browser-e2e.test.ts`), опции `openLogic` в тестовом хелпере (`tests/helpers/synthetic-remake-workspace.ts`) и правок документации (`knowledge/browser-testing.md`, `knowledge/studio-ui.md`, `ROADMAP.md`, `docs/history.md`). Новых зависимостей, ФС/сетевых поверхностей продукта, путей исполнения недоверенного кода, HTML/DOM-вставок, секретов и абсолютных путей в диффе нет; все данные сценария — синтетическая фикстура без ROM/реальных ассетов, правовой режим публикации в сценарии — `remake-project` (`publishable`). `security` может быть закрыт без правок; ниже только nit.

## Область проверки

- **Шаг:** ROADMAP 19.1 — один проект Studio (`game = "dune"`, синтетическая модель кампании): правка текста + палитры уровня + цели миссии → предпросмотр (PNG/reggression) → `publish` → изменённая игра играется; E2E на каждое измерение.
- **Диапазон ревизий:** рабочее дерево относительно `061874e` (коммит шага ещё не сделан), 6 изменённых файлов:
  - `tests/browser-e2e.test.ts` (+397 строк, новый `describe` «Этап 19.1»);
  - `tests/helpers/synthetic-remake-workspace.ts` (+11/−5: импорт типа `OpenLogicConfig`, опция `openLogic`, проброс в `games-configs/<game>.json`);
  - `knowledge/browser-testing.md` (сценарий 6), `knowledge/studio-ui.md` (ссылка на E2E), `ROADMAP.md` (19.1, T12), `docs/history.md` (запись 19.1).
- **Прочитанные инварианты/окружение:** `AGENTS.md`, `.opencode/agents/security.md`, изменённые файлы целиком, `knowledge/browser-testing.md`, `tests/helpers/synthetic-remake-workspace.ts` (полностью), начало `tests/browser-e2e.test.ts` (общие хелперы/критерии `expectCleanReport`), `packages/contracts/src/open-logic.ts` (`openLogicConfigSchema`/`openLogicScenarioConfigSchema`, `validateOpenLogicScenario`, `OpenLogicConfig`), предыдущий security-отчёт `docs/process/security-opencode-20261230-144057.md` (формат).
- **Гейты:** таблица reviewer в входе не приведена (передан только вердикт `APPROVE`), поэтому полный набор не перезапускался и его результаты в отчёт не переносятся; по протоколу `security` полный набор не дублирует. `npm audit --omit=dev` не запускался — `package.json`/lock-файл/Dockerfile не менялись, новых зависимостей нет. `npm run check:boundaries` не запускался — границы пакетов не менялись (хелпер импортирует только типы/контракты, тесты вне границ). Точечные проверки: grep по добавленным строкам диффа на `eval`/`new Function`/`innerHTML`/`outerHTML`/`unsafe-`/`exec(`/`spawn(`/`token`/`secret`/`password`/`api[_-]?key`/`http(s)://`/`../`/`symlink` — совпадений, кроме безвредных `page.evaluate` в тесте, нет; grep по изменённым файлам на абсолютные пользовательские пути (`C:\`, `D:\`, `/Users/`, `/home/`) — в добавленных строках нет (единственное совпадение — историческая запись `docs/history.md:515` про `redactQualityPaths`, не часть диффа).

## Находки

### P0/P1

Нет.

### P2

Нет новых блокирующих/реестровых P2.

**Nit (не блокирует, в реестр не требует):** `tests/helpers/synthetic-remake-workspace.ts:176-181, 316` — опция `openLogic?: OpenLogicConfig` типизирована только на этапе компиляции и пишется в `games-configs/<game>.json` без `validateOpenLogicConfig(...)`. Единственный вызывающий (`tests/browser-e2e.test.ts:812-834`) валидирует сценарий через `validateOpenLogicScenario` перед передачей, поэтому в текущем коде недоверенный/невалидный `remake.openLogic` в синтетический workspace не попадает; это тестовый хелпер, не прод-путь. На будущее (при переиспользовании хелпера в других тестах) можно валидировать `options.openLogic` в `setupSyntheticWorkspace` через `validateOpenLogicConfig` — тогда хелпер сам гарантирует лимиты/строгость схемы (`scenarios.max`, дубликаты `id`).

## Проверенный чек-лист

- **Пути и ФС:** изменений ФС-логики продукта нет. Новый код в `tests/helpers/synthetic-remake-workspace.ts` лишь добавляет поле `openLogic` в JSON синтетического `games-configs/${game}.json` внутри tmp-workspace (`makeTmpWorkspace`/`writeExtracted`), без пользовательского ввода и без выхода за пределы временного каталога (как и ранее для `gameModel`). Новый тест использует уже существующий `startStudioServer` над синтетическим `extracted`-каталогом; путь `path.join(projectWs.ws.root, "extracted")` — из фикстуры, не из запроса. — чисто.
- **Инъекции команд:** новых `exec*`/`spawn*`/shell-вызовов нет; `spawnSync` в начале `tests/browser-e2e.test.ts` не менялся; `r2`/command-policy не затронуты. — не применимо/чисто.
- **Веб/Studio:** маршруты, HTML-рендер, CSP и серверный код Studio не менялись. Сценарий 19.1 работает через существующие локальные эндпоинты (`GET /studio/<game>/`, `GET /studio/<game>/api/state`, `POST /studio/<game>/api/edit`, `POST /studio/<game>/api/logic-regression`, `POST /studio/<game>/api/publish`, `GET /studio/<game>/preview/**`, `GET /remake/<game>/`) на эфемерном `127.0.0.1`-сервере; новых векторов XSS/HTML-инъекции/CRLF/обхода path-guard шаг не добавляет. `expectCleanReport` (существующий) фиксирует отсутствие `consoleErrors`/`pageErrors`/`unhandledRejections`/CSP-нарушений/неудачных запросов и внешних хостов кроме `127.0.0.1`; новый сценарий дополнительно требует пустой `consoleWarnings`. `page.evaluate` используется только для чтения Canvas/`__remakeDebug` и DOM-клика по кнопке формы в самом тесте (комментарий объясняет обход sticky-перекрытия Playwright), в прод-код не попадает. — чисто.
- **Исполнение недоверенного кода:** `eval`/`new Function`/vm/хуки/WASM-загрузчики не менялись; новые поля `game-model`/`openLogic` — декларативные данные синтетического сценария, компилируются/валидируются существующим кодом (никаких генерируемых строк кода). `validateOpenLogicScenario` вызывается явно на входе (`openLogicScenarioConfigSchema` — strict-zod с лимитами `frames`, `events`, `checkpoints`, `id`-дубликатами). — чисто.
- **Валидация и DoS:** новых zod-схем/парсеров/циклов в проде нет; сценарий крошечный (`frames: 2`, 1 checkpoint, 0 events). Тестовые `waitForFunction`/ожидания ограничены таймаутами (10–15 с, тест 180 с), `beforeAll`/`afterAll` корректно закрывают сервер и чистят tmp-workspace (`projectServer?.close()`, `projectWs?.ws.cleanup()`), утечки процессов/временных каталогов не добавляются. — не применимо/чисто.
- **LLM-границы:** LLM в шаге не используется; ответы LLM не участвуют. — не применимо.
- **Сеть, Docker, зависимости:** `package.json`/lock/Dockerfile не менялись, новых зависимостей и install-скриптов нет; `playwright-core` остаётся dev-only в корне; оракул не затронут; тестовый сервер по-прежнему только `127.0.0.1` порт 0; внешних сетевых запросов в сценарии нет (проверяется `expectCleanReport`). — чисто.
- **Утечки и юридический периметр:** в диффе нет ROM, байтов реальных ассетов, `workspace/extracted/`, golden-байтов, приватных ключей/токенов и абсолютных пользовательских путей; фикстура синтетическая (`buildSyntheticCampaignModel` + `buildSyntheticRemakeFixture`), `withNative: false` (без `core/`/`exact-core`/ROM-образа), публикация в сценарии по умолчанию проверяется как `remake-project` + `legal.scope: "publishable"`, `budgets.withinBudget: true`, `violations: []`. Документация (`knowledge/browser-testing.md`, `knowledge/studio-ui.md`, `docs/history.md`, `ROADMAP.md`) описывает синтетическую модель и ограничения, не обещая реальные данные Dune (TD-148/этап 20). — чисто.
- **Границы пакетов:** прод-импорты не менялись; новый импорт в тесте — `@ai-gen-reverser/contracts/open-logic.js` (публичный подпуть контрактов), в хелпере — `import type { OpenLogicConfig }` из того же контракта, что допустимо для `tests/` и не нарушает граф `contracts ← runtime ← sdk`/сервисы. — чисто.

## Пробелы тестов безопасности

- Негативные сценарии самого Studio API (отказ `POST /api/edit`/`/api/publish` на невалидную схему правки, попытка публикации `own-rom-build` без аттестации, отказ path-guard на `preview/**` с `../`/encoded traversal) остаются покрытыми юнит-тестами Studio (вне этого диффа); шаг 19.1 проверяет только позитивный сквозной поток и один «логико-регрессионный» негатив (сломанный сценарий победы). Пробел не вносится шагом — прод-код не менялся.
- E2E по-прежнему не покрывает отказ публикации при конфликте/ошибке аудита пака через UI: сценарий 19.1 проверяет только успешную публикацию с `pack:audit`/`plan:layer-conflicts` в статусе `pass`; ветка UI-ошибки публикации и правовой блокировки (`local-only`/`own-rom-build` без `ownRomAttestation`) — вне периметра шага (юнит-тесты Studio/builder).
- Хелпер `setupSyntheticWorkspace` не валидирует `options.openLogic` (см. nit выше) — при добавлении новых тестовых сценариев стоит валидировать, чтобы синтетический `games-configs` всегда соответствовал `openLogicConfigSchema`.
