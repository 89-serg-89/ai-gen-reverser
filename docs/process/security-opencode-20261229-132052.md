# Повторная проверка безопасности шага 15.4 — правовой контур (ROM и производные только локально)

- Дата: 2026-12-29 13:20 (локальное время)
- Ревизия-база: HEAD `6158a58` + рабочее дерево (23 изменённых + 6 untracked файлов шага, включая `docs/process/security-opencode-20261229-131108.md` и `docs/process/audit-opencode-20261229-130829.md`)
- Тип проверки: подтверждение исправлений по отчёту `docs/process/security-opencode-20261229-131108.md` (P2-1…P2-4) и закрытие P2 аудитора/ревьюера

## Вердикт

**Итоговый вердикт по безопасности шага 15.4: APPROVE — блокирующих уязвимостей (P0/P1) нет.** Все четыре P2 из отчёта `security-opencode-20261229-131108.md` закрыты или осознанно перенесены в реестр долга и подтверждены по коду: `scanTree` считает в лимите `maxEntries` и каталоги/записи (`visitedEntries` до `lstat` и обрыв обхода при достижении лимита), `sanitizeContourText` применяется к `formatZodError`, ошибкам JSON/`build.json`, нарушениям публикаций/игр и `warnings` в `buildReport` (управляющие символы, в т.ч. C1 `\u007f-\u009f`, заменяются, длина ≤400/500); `parseLegalContourReportJson` проверяет тип и лимит `LEGAL_CONTOUR_MAX_REPORT_JSON_CHARS` (32×1024×1024 символов) до `JSON.parse`; остаточные TOCTOU-окна локального злоумышленника зафиксированы в `docs/tech-debt.md` как TD-118, пробелы тестов безопасности — как TD-119. Фиксы P2 аудитора (symlink промежуточного `remake`, `own-rom-build` без производных, сверка `nativeScenes`/`baseCore`) на месте. Новых P0/P1/P2 не выявлено; код не менялся (создан только этот отчёт).

## Проверка исправлений

| P2 (отчёт 131108) | Что проверено в коде | Итог |
| --- | --- | --- |
| P2-1: каталоги не учитывались в лимите `scanTree` | `services/extractor/src/core/legal-contour.ts:128,141-145,160-163` — `visitedEntries += 1` для каждого ребёнка `readdir` до `lstat` (и каталог, и symlink, и файл), проверка `visitedEntries >= maxEntries` в цикле и после цикла с `truncated = true; break`; глубина 32 сохранена; в `scanRoms`/`runLegalContour` `truncated` даёт warning. | Исправлено |
| P2-2: control chars из `build.json` в `violations`/`warnings` и консоли | `services/extractor/src/core/legal-contour.ts:39-46` (`sanitizeContourText`: `[\u0000-\u001f\u007f-\u009f]`→пробел, схлопывание `\s+`, trim, fallback `"invalid"`, `slice(max)`); применён в `formatZodError` (`:169-186`), ошибке JSON/`build.json` (`:306-309`), нарушениях публикации (`:431`), а в `buildReport` (`:556-568, 606-608`) — ко всем `publications[].violations`, `games[].violations`, `games[].warnings`, `warnings`; `contentHash` считается после санитизации (`:589-613`), затем отчёт валидируется. CLI печатает уже санитизированные строки; путь в ошибке `invalid game id` санитизируется `sanitizeQueueMessage`. | Исправлено |
| P2-3: `parseLegalContourReportJson` без лимита размера | `packages/contracts/src/legal-contour.ts:18` (`LEGAL_CONTOUR_MAX_REPORT_JSON_CHARS = 32 * 1024 * 1024`), `:364-382` — проверка `typeof text !== "string"` и `text.length > max` до `JSON.parse`, раздельные ошибки размера/парсинга; `parseLegalContourReport` и валидация `contentHash`/сумм — без изменений. | Исправлено |
| P2-4: TOCTOU `lstat`→`readdir`/`readFile` | Код не менялся (осознанно); риск задокументирован в `docs/tech-debt.md` TD-118 (`services/extractor/src/core/legal-contour.ts`, условие активации — параллельная локальная подмена; отмечено, что лимит записей теперь учитывает и каталоги). | В реестре (TD-118) |
| Пробелы тестов безопасности | Часть закрыта новым тестом control chars (`tests/legal-contour.test.ts`: ключ `legal.publication` с `\u001b[31m\n`, проверка отсутствия control chars и длины ≤512, валидность отчёта); остальное (лимиты/усечение `scanTree`, `build.json` >1 МиБ/битый JSON/symlink, лимит `parseLegalContourReportJson`, CLI/Studio-негативы) — в `docs/tech-debt.md` TD-119. | В реестре (TD-119) |

## Проверка фиксов аудитора (повторно)

- `services/extractor/src/core/legal-contour.ts:195-232` — `inspectWebBuild` отклоняет symlink/файл для `remake` (промежуточный компонент) и `web`; `:252-268` — symlink/не-файл `build.json`; тест «symlink `remake`» присутствует (`tests/legal-contour.test.ts:532-555`).
- `packages/contracts/src/legal-contour.ts:133-152` — `own-rom-build` всегда даёт `containsRomDerivatives: true` и `ownRomAttestation` (нет противоречивой декларации без производных); `legalBuildDeclarationSchema` `.strict()`.
- `services/extractor/src/core/legal-contour.ts:392-419` — симметричные проверки `hasBaseCore`/`declare` для `remake-project`, `containsRomDerivatives`, `containsRomImage`/`containsRecompiledCore`, `nativeScenes` (`hasBaseCore && nativeScenes === 0`, `!hasBaseCore && nativeScenes > 0`), `scope`/`own-rom-build` — на месте.

## Реестр долга и документация

- `docs/tech-debt.md` — добавлен раздел «Правовой контур (15.4)»: TD-118 (остаточные TOCTOU `lstat`→`readdir`/`readFile`, активация — локальная параллельная подмена) и TD-119 (тестовые пробелы: лимиты/усечение `scanTree`, `build.json` >1 МиБ/битый JSON/symlink, лимит размера JSON отчёта, control chars, CLI/Studio-негативы). Дубликатов и «потерянных» P2 из отчётов 130829/131108 нет.
- `knowledge/legal-contour.md`/`docs/cli.md`/`docs/history.md` — согласованы main-агентом; `docs:check` по сообщению main-агента зелёный.

## Гейты и точечные проверки

- Взяты из сообщения main-агента (полный набор не перезапускался): `build`, `legal-contour`+`boundaries` 25 passed, `typecheck`, `docs:check` — зелёные; полный `npm test` ранее 1224 passed/16 skipped (после — изменения только санитайзер/лимит/тесты/доки); таблицы reviewer в этой итерации не приведено — исправления проверены статически по коду. Зависимости/лок-файл не менялись (`npm audit --omit=dev` не требуется).
- Точечные проверки security: чтение `services/extractor/src/core/legal-contour.ts` целиком (726 строк) и изменённых участков `packages/contracts/src/legal-contour.ts` (40–160, 350–386), `git diff 6158a58 -- docs/tech-debt.md`, новые тесты `tests/legal-contour.test.ts:602-641`; `npm test -- tests/legal-contour.test.ts` — **12 passed**; `git status` — новых посторонних/секретных/workspace-файлов нет (как и в первом проходе).

## Чек-лист (дельта)

- **Пути и ФС:** path-guard/проверки symlink без регрессий; ужесточён лимит обхода дерева (каталоги теперь считаются). Остаточные гонки — TD-118. — **ОК.**
- **Инъекции команд / Веб / Исполнение недоверенного кода / LLM / Сеть и зависимости:** исправлениями не затронуты, новых векторов нет. — **ОК / не применимо.**
- **Валидация и DoS:** лимит `scanTree` распространён на каталоги; `parseLegalContourReportJson` ограничен 32 Ми chars и проверяет тип; санитайзер строк линеен (символьный класс + `\s+`), lengths ограничены 400/500/512; схема отчёта `.strict()` с конечными `max`. — **ОК.**
- **Утечки и юридический периметр:** новых файлов данных/абсолютных путей/секретов нет; санитизация вывода отчёта и CLI закрывает control chars из `build.json`; тесты синтетические. — **ОК.**

## Остаточные наблюдения (P2/nit, не блокируют)

1. `packages/contracts/src/legal-contour.ts:54-55` — `noticeSchema`/`violationTextSchema` сами по себе по-прежнему не запрещают control chars: `validateLegalContourReport`/`parseLegalContourReportJson` примут внешний отчёт с управляющими символами в строках (движок-производитель их теперь санитизирует, потребителей внешних отчётов в продукте нет). Можно ужесточить схему (запрет `[\u0000-\u001f\u007f-\u009f]`) при следующем касании контракта — не требует изменения сейчас.
2. `services/extractor/src/core/legal-contour.ts:288` — `JSON.parse(await fs.readFile(buildPathAbs, "utf8"))` по-прежнему читает файл после отдельного `lstat` (окно гонки) — это ровно TD-118; закрывается переходом на `open` с `O_NOFOLLOW` + повторный `fstat`/лимит байт при следующем шаге/в рамках TD-118.
3. Тестовые пробелы, не закрытые новым тестом control chars, остаются в TD-119 (осознанно вынесены main-агентом).
