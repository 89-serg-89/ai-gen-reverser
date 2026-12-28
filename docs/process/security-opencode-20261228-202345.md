# Финальный аудит безопасности шага ROADMAP 15.2 (после закрытия остаточных P2 из `security-opencode-20261228-201824.md`)

- **Дата:** 2026-12-28 20:23:45
- **Диапазон:** рабочее дерево поверх HEAD `57d7621` (этап 15.1); перепроверены изменения в `packages/contracts/src/quality-passport.ts`, `services/extractor/src/core/quality-passport-sanitize.ts`, `tests/quality-passport.test.ts` и окружение (`services/extractor/src/core/quality-passport*.ts`, `src/index.ts`, `knowledge/quality-passport.md`, `docs/tech-debt.md`).
- **Основание:** `docs/process/security-opencode-20261228-201824.md` (остаточные P2-1/P2-2/P2-3, TD-59).

## Вердикт

**APPROVE (финально) — блокирующих уязвимостей P0/P1 нет, остаточных P2, требующих правок в этом шаге, нет; остаются только принятые/задокументированные риски hardening.** Все три остаточных пункта закрыты по существу: (1) preflight контракта проверяет типы «горячих» массивов до zod и ограничивает суммарные ссылки кластеров/очереди (`QUALITY_PASSPORT_MAX_TOTAL_LINKS = 200 000`), исходный вектор `390×5000` невалидных элементов `clusters[].entries` отклоняется до `safeParse`; (2) `formatZodIssues` режет путь до 200 и сообщение каждого issue до 300 символов (≤25 issues, итог ограничен — гигантская enum-строка больше не раздувает сообщение); (3) `redactQualityPaths` переведён на жадное сопоставление до явных разделителей — проверены `C:/…`, `file:///…`, UNC, Unix с пробелами и ранее утекавший `…\My for review\secret.rom` (теперь полностью `<path>`), без перередактирования `https://…`, `and/or`, относительных `src/core/foo.ts`, без ReDoS (200 тыс. символов — 0–1 мс). Остаточные риски: зависимость `zod 3.25.76` (GHSA-mrhx-c7xc-m3w5, TD-59 — npm audit по-прежнему high, установка не менялась) и ограниченная глубина типовой предпроверки вложенных полей (при крафченом JSON ~4 МБ всё ещё можно получить ~1.3–2 млн zod-issues и пик ~380–440 МБ heap / ~2 с, но это ограничено лимитом 2 млн узлов, не роняет процесс при heap 512 МБ в проверенных кейсах и не является блокирующим). Код не менялся.

## Гейты

- `npm run typecheck` — **PASS**.
- `npm run check:boundaries` — **PASS** (13/13).
- `npx vitest run tests/quality-passport.test.ts` — **PASS** (11/11; наборы по санитизации, preflight и контрольным символам зелёные, включая `390×5000`, гигантскую enum-строку и `My for review\…`).
- `npm run build` / `npm run docs:check` — по сообщению пользователя зелёные; собранный `packages/contracts/dist/quality-passport.js` и `services/extractor/dist/core/quality-passport-sanitize.js` соответствуют текущему исходнику (проверено импортом и прогонами выше).
- Полный `npm test` не перезапускался (по указанию — чтобы не флейкать perf-тест); по данным пользователя и прошлых прогонов: 1192 passed / 16 skipped.
- `npm audit --omit=dev` — **FAIL (pre-existing, TD-59):** `zod 3.25.76 < 4.6.6` GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404 (high) и транзитивный `openai`; `package.json`/`package-lock.json` шагом не меняются.

## Что перепроверено

1. **Preflight и лимиты (`packages/contracts/src/quality-passport.ts`):**
   - `QUALITY_PASSPORT_MAX_TOTAL_LINKS = 200_000` (`:73`), `preflightJsonComplexity` (`:589-624`) — глубина ≤64, узлы ≤2 000 000, массивы ≤10 000.
   - `preflightStringArray` (`:626-641`) и `preflightQualityPassportReport` (`:647-781`): `entries[]` должны быть объектами; `clusters[].entries[]` — строки + суммарный лимит 200k ссылок (`:683-698`); `queue[].affectedEntries[]` — строки, `expectedChanges[]` — объекты со строковым `entryId`, суммарный лимит 200k (`:699-724`); `rerun.history[].entries[]` — объекты со строковым `id`, `openCauses[]` — строки (`:725-750`); `changes.*` — типизированные массивы с лимитами (`:751-778`). Проверено: `clustered = {clusters: Array(390) × {entries: Array(5000).fill(0)}}` теперь отклоняется сообщением `clusters[0].entries[0]: expected string` до zod (тест `:417-431`).
   - `formatZodIssues` (`:564-578`): `boundIssueText(where, 200)`, `boundIssueText(issue.message, 300)`, ≤25 issues + строка «omitted». Проверено на гигантской enum-строке в тесте `:433-445`.
   - `max()` на массивах/records и `.strict()` сохранены; валидатор больше не использует `includes` для очереди (`Set`, `:855`-раздел в актуальной нумерации).
2. **Санитизация (`services/extractor/src/core/quality-passport-sanitize.ts:7-19`):**
   - Жадные регексы до явных разделителей `"'<>|,;:`/перевода строки; `FILE_URL_RE`, `UNC_RE`, `WINDOWS_DRIVE_RE` (оба слэша, пробелы, прозаические слова), `UNIX_PATH_RE` (одиночные сегменты, пробелы).
   - Проверено на `failed opening C:\Users\John Doe\My for review\secret.rom while reading` → `failed opening <path>`; `C:/…`, `file:///…`, `\\server\share\…`, `/home/john doe/for review/secret.rom` — полностью `<path>`; `https://example.com/path`, `and/or`, `src/core/foo.ts` — не тронуты; `open /etc/passwd: detail failed` → `open <path>: detail failed`; длинная строка 200k символов — 0 мс (ReDoS нет).
3. **ФС/TOCTOU и управляющие символы:** исправления прошлой итерации (`checkPathComponents`, `O_NOFOLLOW`, `dev/ino`/`realpath` до/после открытия, `isSafeNonEmptyFile` через открытие, `readRegularFileWithLimit` с `rootDir`, запрет `\u0000-\u001f\u007f` в `improvement`/`toolFingerprint` в контракте и движке, CLI exit 1) не откатились и остаются в силе; hardlink и Windows-ограничения задокументированы в `knowledge/quality-passport.md`.

## Остаточные риски (P2, не блокируют; можно вести в TD-59 / hardening)

**R-1. `zod 3.25.76` (GHSA-mrhx-c7xc-m3w5, CVE-2023-54404) — TD-59.** `npm audit --omit=dev` остаётся high; обновление до `zod ≥4.6.6` — breaking, вынесено в реестр. Новые пути защищены preflight/лимитами, но сам zod по-прежнему накапливает issues на элемент до `formatZodIssues`. Рекомендация: не откладывать апгрейд надолго; после него preflight можно упростить.

**R-2. Типовая предпроверка покрывает «горячие» массивы, но не все вложенные поля: при крафченом JSON ~4 МБ всё ещё возможны ~1.3–2 млн транзиентных zod-issues и пик ~380–440 МБ heap / ~2 с.** Проверено на собранном контракте: `entries = 5000 × {gaps: 256×0}` — отклонено за ~1.27–1.36 с, heap ~380 МБ (проходит при `--max-old-space-size=512`); `rerun.history = 100 × {entries: 5000×{id:"a"}}` — ~2.0–2.2 с, heap ~424–435 МБ (также проходит при 512 МБ). Причина: не проверяются типы элементов `entries[].checks/causes/gaps/warnings`, значения `capabilities/metrics`, поля `history[].entries[]` кроме `id`, поля `expectedChanges[]` кроме `entryId`; общий предел 2 000 000 узлов допускает такой объём. Это ограничено (не рост с размером входа сверх лимитов, без OOM в проверенных 512-МБ кейсах, итоговое сообщение ≤~1.2 КБ) и не блокирует; для устойчивости к контейнерам с меньшим heap рекомендуется либо расширить `preflightQualityPassportReport` проверкой типов перечисленных элементов/значений (дёшево, O(n) без аллокаций), либо снизить `QUALITY_PASSPORT_MAX_JSON_NODES` (например, до 300–500k, если совместимо с реальными корпусами), либо закрыть TD-59 апгрейдом zod. Аналогично для артефактного preflight (`MAX_ARTIFACT_NODES = 500_000`).

**R-3. Осознанное перередактирование хвоста фразы.** Жадные регексы поглощают текст до явного разделителя (например, `failed opening /tmp while reading` → `failed opening <path>` без хвоста). Это безопаснее утечки пути и задокументировано в комментарии `quality-passport-sanitize.ts:3-5`; на отчётность/безопасность не влияет. Минорно: двоеточие внутри POSIX-имени файла оборвёт редактирование после него — теоретический остаток, не влияет на типовые пути/логи.

## Проверенный чек-лист (кратко)

- **Пути/ФС:** slug, `isSafeExactCoreFilePath`, компонентная проверка symlink, `O_NOFOLLOW` (POSIX), `dev/ino`/`realpath` до/после открытия, `readRegularFileWithLimit` с `rootDir`, атомарная запись в `workspace/extracted/` (наследует TD-112); hardlink/Windows-гонки задокументированы. Остаточных эксплуатируемых обходов нет.
- **Инъекции команд:** новых `exec`/shell/r2-путей нет; `--oracle` только проверка наличия; существующий `execFile` с argv. Чисто.
- **Веб/Studio:** шаг не меняет HTTP/HTML/CSP/клиент. Не применимо.
- **Исполнение недоверенного кода:** нет `eval`/`new Function`/`vm`/хуков; только детерминированный разбор JSON/артефактов через zod после preflight. Чисто.
- **Валидация/DoS:** `.max()` на массивах, лимит ключей records, preflight сложности и типов «горячих» массивов, лимит 200k ссылок, `formatZodIssues` ≤25 issues × (путь ≤200, сообщение ≤300), `Set` в очереди, прототип-поллюшен/ReDoS не найдены. Остаточные R-1/R-2 (не блокируют).
- **LLM-границы:** шаг без LLM; `pipelineError` — данные, санитизируются и обрезаются; секреты не логируются. Чисто.
- **Сеть/Docker/зависимости:** новых зависимостей/лок-файла/Dockerfile-правок нет; оракул dev-only (boundaries зелёный); `npm audit` — pre-existing zod/openai (TD-59 / R-1).
- **Утечки/юрпериметр:** в диффе нет ROM/ассетов/golden/ключей/абсолютных пользовательских путей (в тестах — вымышленные `C:\Users\John Doe`); паспорт только с метаданными в gitignored `workspace/extracted/`; тесты синтетические; новые отчёты в `docs/process/` не содержат ROM/ассетов.

## Пробелы тестов (не блокирующие, для полноты)

- Нет тестов/бюджетов памяти на вложенные не-«горячие» поля из R-2 (`entries[].gaps/checks/causes/capabilities/metrics` с неверными типами, `history[].entries` без полей кроме `id`) и аналогичного 500k-узлового кейса для артефактов.
- Symlink-тесты по-прежнему пропускаются без прав на symlink (Windows), нет тестов на symlink промежуточного каталога `core/analysis/remake`, hardlink, symlink-цель `--output`/`extracted/queue/report.json`, превышение 16 МиБ артефакта и 32 МиБ отчёта.
- Нет CLI-тестов `--rom` вне `workspace/`/через symlink, `--improvement`/`--tool-fingerprint` пустые/>128, битый/огромный `extracted/queue/report.json`, `"… belongs to another ROM"` и небезопасных `files.wasm.file`/`files.romImage.file`.
