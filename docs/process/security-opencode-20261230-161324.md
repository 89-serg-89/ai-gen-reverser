# Security-аудит шага 19.2 (этап 19): пользовательские сценарии правок без кода и документация

## Вердикт

Блокирующих уязвимостей (P0/P1) нет. Прод-код не менялся: ревизия трогает только E2E-тесты (`tests/browser-e2e.test.ts`, `tests/helpers/synthetic-remake-workspace.ts`) и документацию (`README.md`, `ROADMAP.md`, `docs/README.md`, `docs/history.md`, `knowledge/browser-testing.md`, `knowledge/studio-ui.md`). Недоверенного ввода и новых путей исполнения кода не добавлено; тестовая обвязка остаётся на синтетической фикстуре, локальном `127.0.0.1`-сервере с эфемерным портом, временном каталоге ОС и проверяет чистоту отчёта браузера (ноль ошибок/CSP/внешних запросов). Утечек путей/секретов/реальных ассетов в дифе нет. Замечания только уровня nit/P2 (гигиена документации и тестовой обвязки), не блокируют.

## Область проверки

- **Шаг ROADMAP:** 19.2 «Пользовательские сценарии правок без ручного кода (тексты, спрайты/палитры/тайлы, правила и скрипты логики) и документация».
- **База/ревизия:** рабочее дерево относительно `HEAD` (`d571948`), 8 изменённых файлов, `+713 / −158` (только текст: `git diff --numstat` без бинарных/новых файлов).
- **Ключевые файлы (прочитаны целиком/в объёме изменения):**
  - `tests/browser-e2e.test.ts` (новый раздел «Этап 19.2», вынос общих хелперов наверх);
  - `tests/helpers/synthetic-remake-workspace.ts` (`buildSyntheticCampaignModel(..., { missionScripts })`);
  - `README.md`, `knowledge/browser-testing.md`, `knowledge/studio-ui.md`, `ROADMAP.md`, `docs/history.md`, `docs/README.md`;
  - окружение обвязки: `tests/helpers/fixture-rom.ts` (`makeTmpWorkspace`/`removeDirQuietly`), `scripts/browser-harness.mjs` (`startStudioServer`/`startStaticServer`), `docs/architecture.md` («Инварианты и безопасность»), `AGENTS.md`.
- **Гейты:** полный набор не перезапускался; по таблице ревьюера `npm test`, `typecheck`, `build`, `check:boundaries`, `docs:check`, `test:e2e` — зелёные (таблица ревьюера в отчёте шага). Зависимости/лок-файл не менялись — `npm audit` не требовался, `check:boundaries` точечно не перезапускался (границы не затронуты).
- **Точечные проверки:** `git status --porcelain --untracked-files=all` (нет untracked/мусора, только 8 M-файлов), `git diff --check` (чисто), grep по диффу на абсолютные пути/секреты/ключи (совпадений нет), grep по изменённому тесту на `exec`/`eval`/`new Function`/`addInitScript`/`bypassCSP`/`ignoreHTTPSErrors` (совпадений нет), grep по новому разделу README на сырой HTML/`javascript:`/`onerror` (совпадений нет).

## Находки P0/P1/P2

**P0/P1:** нет.

**P2 / nit:**

1. `docs/history.md:684` — nit (гигиена процесса, не безопасность): в записи шага 19.2 оставлен плейсхолдер `**Процесс/P2:** (заполняется после reviewer/security).` Его нужно заменить итогом по ревью/безопасности до коммита шага (по аналогии с записью 19.1 строкой выше), иначе в историю попадёт незаполненная строка. Вектора эксплуатации нет.
2. `tests/browser-e2e.test.ts:67-84` — nit/hardening: новые общие хелперы `postJson` и `fetchPng` не проверяют, что URL относится к `127.0.0.1` (origin тестового сервера), и не проверяют `Content-Type` у `postJson` перед `response.json()`. Сейчас все вызовы строят URL из `graphicsServer.url`/`logicServer.url` (локальный эфемерный порт) и URL-литералов, так что достижимого вектора нет; для устойчивости обвязки можно проверять origin или хотя бы статус до парсинга (как сделано в `fetchPng`). Не блокирует.
3. `tests/helpers/synthetic-remake-workspace.ts:87` — nit: `options.missionScripts?.[missionId]` — обычный доступ по ключу; `missionId` формируется из фиксированного списка домов (`alpha_mission1` и т.п.), прототип-поллюшен/подмена ключа из недоверенного ввода невозможны (helper вызывается только тестами). Отдельных действий не требуется; отмечено для полноты проверки.

## Проверенный чек-лист

- **Пути и ФС:** новых операций с пользовательскими путями нет. `setupSyntheticWorkspace` и `makeTmpWorkspace` пишут в `os.tmpdir()/agr-test-*`, очистка в `afterAll` (`removeDirQuietly`, best-effort с ретраями на Windows). Новый сценарий читает `extracted/<game>/remake/pack.json` только из временного root'а теста (`graphicsWs.ws.root`, game — константа `"dune"`); `writeExtracted` вызывается с константными относительными путями. Symlink/TOCTOU-векторов нет (недоверенный ввод отсутствует). — **ОК**
- **Инъекции команд:** новых `exec`/`spawn`/shell-строк нет; grep по изменённому тесту на `execSync`/`exec(`/`eval`/`new Function` — пусто. — **ОК**
- **Веб/Studio:** прод-код Studio/HTTP-слоя не менялся. Тесты работают с локальным `127.0.0.1`-сервером на порту `0` (`scripts/browser-harness.mjs:375,456`), проверяют `output.legal` (`remake-project`/`publishable`), бюджеты и `expectCleanReport` (ноль console/page errors, CSP-нарушений, failed requests; все http-запросы — только `127.0.0.1`). DOM-клик `button.click()` через `evaluate` — осознанный обход перекрытия sticky-элементами, селектор фиксированный, ответ проверяется по статусу 200; XSS/DOM-инъекции не создаёт (значения передаются аргументами `evaluate`, не интерполяцией в код). Изменённая документация — чистый Markdown без сырого HTML/скриптов/`javascript:` (grep пусто). — **ОК**
- **Исполнение недоверенного кода:** `eval`/`new Function`/vm-обвязка не менялись; `missionScripts` в `buildSyntheticCampaignModel` проходят через `parseGameModel` (zod-валидация) и заданы литералами в тесте; `openLogic`-сценарий валидируется `validateOpenLogicScenario`. Прод-пути хуков/`virtual:*`/`project.json` не затронуты. — **ОК**
- **Валидация и DoS:** новых десериализаций недоверенных данных нет; E2E-загрузки ограничены локальным сервером и таймаутами Playwright (`waitForResponse`/`waitForFunction` с `timeout`); `postJson`/`fetchPng` обращаются только к синтетическим ответам. — **ОК**
- **LLM-границы:** шаг не трогает LLM-клиенты/промпты/ассистента; документация лишь ссылается на существующий `knowledge/studio-assistant.md`. Ключи/секреты в дифе отсутствуют (grep). — **ОК / не применимо**
- **Сеть, Docker, зависимости:** `package.json`/`package-lock.json`/`Dockerfile` не менялись; новых зависимостей нет; Playwright по-прежнему dev-only, браузеры в `workspace/browsers/`; новые серверы — только `127.0.0.1`, порт `0`. — **ОК**
- **Утечки и юридический периметр:** в дифе только текст/метаданные/синтетические цвета и строки; реальных ROM/ассетов Dune, base64-блобов, golden-байтов, `workspace/extracted/`, приватных ключей и абсолютных пользовательских путей нет (`git diff --numstat` — 8 текстовых файлов, grep по `[A-Za-z]:\\`, `/Users/`, `/home/`, `token=`, `password`, `secret`, `api_key` — пусто). Публикация в тестах — синтетический `remake-project`, `scope: publishable`; скриншоты/PNG в git не пишутся. — **ОК**

## Пробелы тестов безопасности

- Новые E2E-сценарии 19.2 проверяют функциональный поток (спрайт/палитра/тайл, правило/скрипт → предпросмотр/регрессия → publish → игра), но не добавляют негативных кейсов безопасности Studio API (например, отказ `POST /api/edit` с невалидной схемой/выходом за `workspace/extracted/`, попытка `overrides`/`patches` с путями traversal, отказ публикации с недопустимым `mode`). Это существующий пробел обвязки (покрытие — в юнит-/интеграционных тестах Studio), новых регрессий шаг не вносит; для этапа 20 имеет смысл явно закрепить негативные E2E-кейсы на границах Studio API.
- `docs/history.md` шага 19.2 содержит незаполненный плейсхолдер `Процесс/P2` (см. nit 1).
