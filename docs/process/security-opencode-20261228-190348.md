# Аудит безопасности — Этап 15.1 (очередь «обработать всё», `process-all`)

**Вердикт: APPROVE.** Блокирующих уязвимостей (P0/P1) не найдено. Найдены только P2-замечания (утечка абсолютных путей в ошибках родительского процесса, неограниченное чтение кэша/манифестов до валидации, TOCTOU/повторная проверка realpath при записи, отсутствие таймаута/группового kill у дочерней задачи — частично уже TD-108). Все проверенные векторы (path traversal, symlink-escape, command injection, prototype pollution, инъекции в zod/JSON) закрыты или недостижимы из недоверенного ввода.

## Область проверки

- Шаг ROADMAP: **15.1** — очередь «обработать всё» (`process-all`).
- База: рабочее дерево поверх `HEAD` `be55cc5` (`git status --short` + `git diff HEAD` + новые файлы).
- Ключевые файлы:
  - `packages/contracts/src/process-queue.ts` (новый), `packages/contracts/src/index.ts`;
  - `services/extractor/src/core/process-queue.ts` (новый), `services/extractor/src/core/game-identity.ts` (новый);
  - `services/extractor/src/agents/rom-inspector-agent.ts` (вынесение `game-identity`);
  - `src/index.ts` (`resolveQueueJsonPath`, `canonicalizeQueuePath`, `writeFileAtomic`, `runQueueChild`, `sanitizeQueueMessage`, `queueChildFailure`, `assertQueueOutputFiles`, `runProcessAllCommand`, ветка `process-all`), `src/cli-commands.ts` → `docs/cli.md`;
  - окружение: `packages/contracts/src/node/path-guard.ts`, `services/extractor/src/core/m68k-linked-core.ts`, `exact-core.ts`, `remake-pack.ts` (используются для валидации кэша);
  - тесты `tests/process-queue.test.ts`, доки `knowledge/process-queue.md`, `docs/architecture.md`, `docs/tech-debt.md`, `docs/history.md`, `AGENTS.md`, `README.md`, `ROADMAP.md`.

## Гейты

| Гейт | Результат | Суть |
| --- | --- | --- |
| `npm test` | pass (по данным родительской сессии) | 1180 passed / 16 skipped |
| `npm run typecheck` | pass (по данным родительской сессии) | — |
| `npm run build` | pass (по данным родительской сессии) | — |
| `npm run docs:check` | pass (по данным родительской сессии) | `docs/cli.md` актуален |
| `npm run check:boundaries` | pass (перепроверено) | 13 passed, контракт браузерно-безопасен (только `zod` + `content-hash`), Node-builtins остаются в Extractor |
| `npm audit` | skip | новых зависимостей/изменений `package.json`/lock в шаге нет |

## Находки P0/P1

Нет.

## Находки P2

### P2-1. Абсолютные пути в отчёте/консоли при ошибках родительского процесса (CWE-209 / CWE-532)

- **Где:** `src/index.ts:839-874` (`runTask`: `resolveExistingInsideWorkspace` на :840, `assertQueueOutputFiles` на :859/:872), `services/extractor/src/core/process-queue.ts:116-124` (`normalizeErrorText` без redactions), `:528-535` (запись ошибки в отчёт), `src/index.ts:927` (печать `entry.error`), `src/index.ts:938-941` (top-level `catch` печатает `error.message` как есть). Также `src/index.ts:688-702` (`queueChildFailure`/`sanitizeQueueMessage`) вырезает только `workspaceRoot`/его realpath, но не app-root/домашний каталог/пути r2 из stderr дочернего процесса.
- **Вектор:** ошибки, генерируемые в родителе, не проходят через `sanitizeQueueMessage`. Например, если ROM исчез/переименован между `discoverProcessQueueInputs` и `runTask`, `resolveExistingInsideWorkspace` бросает `ROM path not found: D:\Users\<user>\workspace\roms\a.gen` (`path-guard.ts:44` подставляет абсолютный `filePath`); `lstat` с `EACCES` в `assertQueueOutputFiles` также содержит абсолютный путь. Это попадает в `normalizeErrorText(error)` без redactions → в `extracted/queue/report.json`, в stdout (`FAILED ...`) и в `error` записи отчёта. Top-level `catch` (`Process queue failed: ...`) печатает `error.message` путей из path-guard (включая абсолютные пользовательские) без санитизации. Аналогично stderr `extract-all`/`recompile` может содержать абсолютные пути вне workspace (node/r2/home/temp), которые `sanitizeQueueMessage` не вырезает.
- **Почему важно:** инвариант «никаких абсолютных пользовательских путей в отчётах/логах»; отчёт лежит в `workspace/extracted` (может быть передан/приложен при разборе ошибок), консоль/CI-логи сохраняются.
- **Фикс:** в CLI `runTask` оборачивать ошибки в `sanitizeQueueMessage(errorMessage, workspaceRoot)` (или передавать список redactions в движок и применять его в `normalizeErrorText` для `resolveGame`/`runTask`); санитизировать `error.message` в top-level `catch`; в `sanitizeQueueMessage` вырезать также `getAppRoot()`/`os.homedir()`/`os.tmpdir()` (или обобщённо любые абсолютные пути Windows `[A-Za-z]:\\...` / POSIX, кроме относительных `workspace/...`), сохранив относительные пути.

### P2-2. Неограниченное чтение кэша/манифестов до валидации и отсутствие лимита на число входов (CWE-400 / CWE-770)

- **Где:** `src/index.ts:785` (`readFile(cacheAbs, "utf8")` без `stat.size`), `:886`, `:890`, `:898` (`readFile` `linked-core.json`/`exact-core.json`/`remake/pack.json` в `isCacheOutputValid`), `:801` (`loadGameConfigEntries` читает все `.json` из `games-configs` без лимита размера/числа), `services/extractor/src/core/process-queue.ts:238-265` (discovery читает байты всех ROM без лимита числа записей), `:242`/`:255` (TOCTOU: `stat.size` проверяется до `readFile`, файл может подрасти между вызовами). `PROCESS_QUEUE_MAX_ENTRIES = 100_000` применяется только при валидации отчёта/кэша в конце/при persist, а не к `entries` до запуска.
- **Вектор:** подменённый/огромный `extracted/queue/cache.json`, `remake/pack.json`, `linked-core.json` или `games-configs/*.json` целиком читаются в память и парсятся до проверки zod-лимитов; десятки тысяч ROM в `workspace/roms` читаются в память до старта пула (частично покрыто TD-109) и при >100 000 записей отчёт падает уже после выполнения задач (в `stringifyProcessQueueReport`/`validateProcessQueueReport` при `persist`). Требуется локальная запись в workspace (или вредоносный контент от пользователя/проекта), поэтому P2.
- **Фикс:** проверять `stat.size` (например, ≤ 16–64 МиБ) перед `readFile` кэша/манифестов/конфигов; ограничить число входов discovery (`maxEntries = PROCESS_QUEUE_MAX_ENTRIES` и/или внятная ошибка до запуска); перепроверять размер после чтения (или читать потоково) для закрытия TOCTOU `stat`→`readFile`.

### P2-3. `writeFileAtomic` не перепроверяет realpath родителя в момент записи (CWE-367, TOCTOU/symlink)

- **Где:** `src/index.ts:625-646` (`writeFileAtomic`), вызовы `:802-805` (`persist`) и `:3762` (`rebase-project`); `resolveQueueJsonPath`/`resolveExtractedOutputPath` вызываются один раз в начале `runProcessAllCommand` (`:776-777`).
- **Вектор:** очередь работает минуты/часы; `cacheAbs`/`reportAbs` фиксируются в начале. Если между стартом и `persist` заменить каталог-предок внутри `workspace/extracted` на symlink/junction наружу, `writeFileAtomic` сделает `mkdir`/`writeFile(tmp)`/`rename` по лексическому пути и запишет temp/итоговый файл вне `workspace/extracted` (проверка `lstat` цели проверяет только файл, а не предков). Аналогично для `project.json` в `rebase-project`. Требуется локальный актор с правом записи в `workspace/extracted` (у него уже есть запись рядом), поэтому P2-hardening.
- **Фикс:** в `writeFileAtomic` повторно вызывать `resolveExtractedOutputPath(targetAbs)` (или проверять `realpath` родителя внутри `extracted` и писать в уже разрешённый real-path каталог) непосредственно перед `mkdir`/`writeFile`/`rename`; на Windows дополнительно отклонять symlink/junction-компоненты пути предка.

### P2-4. Зависшая дочерняя задача и убийство только прямого процесса (CWE-400; частично TD-108)

- **Где:** `src/index.ts:648-676` (`runQueueChild`: нет `timeout`, `child.kill()` шлёт сигнал только прямому процессу), `src/index.ts:807-814` (SIGINT/SIGTERM только ставят `AbortController`).
- **Суть:** отсутствие таймаута уже зафиксировано в `docs/tech-debt.md` как **TD-108** (зависший `recompile --link`/`extract-all` навсегда занимает слот пула до `jobs`). Дополнительно: на POSIX `child.kill()` не убивает внучатые процессы (если `extract-all` порождает r2/иные дочерние процессы), они могут остаться сиротами и продолжать писать в тот же `extracted/<game>/` или занимать CPU; на Windows `TerminateProcess` также не гарантирует завершение внуков. Рекомендуется добавить `timeout`/`killSignal` в `execFile`, на POSIX запускать дочерние задачи в отдельной группе (`detached` + `process.kill(-pid)`) либо документировать/эскалировать в TD-108.

### P2-5. `workspace/roms`-symlink внутри workspace сканирует чужие каталоги (CWE-59, hardening)

- **Где:** `services/extractor/src/core/process-queue.ts:153-156` (`realRomsRoot` проверяется только на «внутри `realWorkspace`», но не на «внутри `workspace/roms`»/не запрещается быть symlink), `:158-176` (дети-symlink пропускаются, но сам корень — нет).
- **Вектор:** symlink/junction `workspace/roms -> workspace/extracted` (или на корень workspace) проходит проверку и сканер рекурсивно обходит каталоги вне `roms/`, трактуя файлы с расширениями `.gen/.bin/.md/.smd` как ROM (например, markdown-отчёты). Выход за пределы workspace невозможен (realpath-проверка есть), выходы всё равно пишутся в `extracted/<game>/` через path-guard, поэтому P2-hardening.
- **Фикс:** отклонять `workspace/roms`, если `lstat(romsRoot).isSymbolicLink()` (или требовать `realRomsRoot === path.join(realWorkspace, "roms")`), и явно документировать поведение.

## Проверенный чек-лист

- **Пути и файловая система.**
  - `--rom`: `collectExplicitRoms` (`services/extractor/src/core/process-queue.ts:180-205`) делает `realpath` → проверка `isInside(realWorkspace, realPath)` → `stat().isFile()`, id строится от `realWorkspace`; symlink-выход за workspace и не-файлы отклоняются, `../`/абсолютные снаружи — отклоняются. TOCTOU `realpath`→`readFile` возможен только локальным актором (см. P2-2/P2-3).
  - Сканирование `workspace/roms`: дети-symlink пропускаются, `realpath` каждого файла проверяется внутри `realWorkspace` (`:143-178`); замечание по symlink самого корня — P2-5.
  - `--output`/`--cache`: `resolveExtractedOutputPath` (лексически внутри `extracted/` + `resolveRealPath` предков), обязательный `.json`, отказ на symlink/не-файл (`src/index.ts:605-618`); сравнение канонических путей (Windows lowercase, realpath существующих предков) исключает запись в один файл разными написаниями (`:620-623`, `:778-780`). Запись — temp+rename в том же каталоге с `randomUUID`, отказ перезаписывать symlink/не-файл (`:625-646`). Повторная проверка realpath в момент записи — P2-3.
  - Выходы задач: `runProcessQueue` валидирует каждый output (`services/extractor/src/core/process-queue.ts:505-518`) — длина ≤512, без `\`/`\0`, префикс `extracted/<game>/`, без `.`/`..`/пустых сегментов; затем zod-схема отчёта/кэша дополнительно проверяет то же (`packages/contracts/src/process-queue.ts:56-78`, `:178`, `:236-247`, `:313-318`). `game` — slug `^[a-z0-9][a-z0-9-]*$` (≤128) из `slugifyGameName`, поэтому `..`/разделители/`-` в начале невозможны.
  - `isCacheOutputValid` для `pack.assets`: путь строится как `extracted/${record.game}/remake/${asset.path}` и прогоняется через `resolveExtractedOutputPath` (`src/index.ts:901-905`) — абсолютный/`..`-путь в подменённом `pack.json` упирается в path-guard (исключение ловится `catch { return false }`). `record.game`/`outputs` дополнительно ограничены схемой кэша.
  - Zip-slip/распаковка: в шаге не применимо (очередь не распаковывает архивы).
- **Инъекции команд.**
  - Новых `exec`/shell нет; `runQueueChild` использует `execFile(process.execPath, [fileURLToPath(import.meta.url), ...args])` (`src/index.ts:653-656`), argv-массив без shell.
  - Аргументы: `absRom` приходит из `resolveExistingInsideWorkspace` (абсолютный путь внутри workspace, не начинается с `-`), `--output extracted/<game>/core` — slug из `[a-z0-9-]`, не опция. Инъекция через имя ROM/конфиг/вывод невозможна.
  - `cwd`/`env` наследуются от родителя (`env: process.env`); дочерний процесс — тот же CLI, недоверенный ROM не влияет на окружение.
- **Веб/Studio/XSS/CSP.** Не применимо: шаг не добавляет HTTP-маршрутов, HTML-рендера и клиентского JS; `process-all` — только CLI. `report.json`/`cache.json` пишутся как JSON, не раздаются HTTP-слоем как HTML.
- **Исполнение недоверенного кода.** Нового `eval`/`new Function`/`vm` нет; хуки/моды не затрагиваются. Недоверенный ROM обрабатывается существующими `recompile`/`extract-all`; `game`/slug из заголовка ROM/имени файла нормализуется `slugifyGameName` и не попадает в код/аргументы-опции.
- **Валидация данных и DoS.**
  - Контракт `process-queue`: `.strict()` на всех объектах отчёта/кэша, лимиты путей (512), ошибок (1024), game (128), outputs (64), записей (100 000), `rom.size` (32 МиБ), `pipelineVersion` (1..1e6), сортировка/уникальность `cacheKey` и пересчёт `summary`; ключ кэша и префикс выходов перепроверяются в `superRefine` (`packages/contracts/src/process-queue.ts:169-320`). JSON парсится без `reviver`/merge, `__proto__`/лишние ключи отсекаются `.strict()` (прототип-поллюшен не достижим).
  - `discoverProcessQueueInputs`: пустые/>32 МиБ файлы попадают в `loadError` без чтения; однако нет лимита на число входов/суммарный размер и чтение всех ROM в память (P2-2, TD-109).
  - `loadGameConfigEntries`/`JSON.parse` конфигов без zod-схемы (только проверка типов `id`/`romFile`), без лимита размера (P2-2); пути-матчинг `configMatchesRom` не трогает ФС и не даёт инъекции.
  - Небезопасная десериализация: только `JSON.parse` + zod; битый кэш/отчёт → `ProcessQueueValidationError`, код 1 (тест есть). Ошибки WASM/native-core не затронуты.
- **LLM-границы.** В самой очереди LLM не вызывается; дочерние `extract-all`/`recompile` наследуют существующие границы (structured outputs/zod), новых путей «вывод LLM → путь/команда/HTML» нет. В отчёт попадает только обрезанный stderr/stdout дочернего процесса (см. P2-1 по утечке путей/возможных секретов из stderr).
- **Сеть, Docker, зависимости.** Новых зависимостей и изменений `package.json`/lock/Dockerfile нет; оракул не затронут (boundaries 13/13 pass). CLI не поднимает сетевых серверов. Секретов/токенов в диффе и новых файлах нет (проверено grep по добавленным файлам). Дефолтные пути/порты не меняются.
- **Утечки и юридический периметр.** В дифе/новых файлах нет ROM, байтов реальных ассетов, `workspace/extracted/`, `workspace/roms/`, golden-байтов и приватных ключей; тест использует синтетическую фикстуру `makeTmpWorkspace`. Абсолютные пользовательские пути в док/коде не зашиты; утечка абсолютных путей в выводимых ошибках — см. P2-1. Новый отчёт `docs/process/audit-opencode-20261228-185232.md` — артефакт аудитора, не этого шага.

## Пробелы тестов безопасности

- Нет теста, что `error` в `report.json`/консоли не содержит абсолютных путей (в т.ч. сценарий исчезновения ROM между discovery и `runTask`, ошибки `lstat` с абсолютным путём, нештатный stderr дочернего процесса с путём вне workspace) — закрытие P2-1.
- Нет теста на symlink/junction `workspace/roms` наружу (есть общая проверка path-guard) и внутрь workspace (`workspace/roms -> workspace/extracted`) — P2-5.
- Нет теста на symlink-родитель/гонку для `--output`/`--cache` (например, symlink-каталог внутри `extracted/`, указывающий наружу; symlink-файл проверяется). Нет теста, что `writeFileAtomic` отказывает при подмене предка.
- Нет тестов на `__proto__`/прототип-поллюшен и лишние поля в JSON кэша/отчёта (`.strict()` реализован, но негативный кейс не зафиксирован).
- Нет теста на подменённый `pack.json` с `assets[].path` = `../...`/абсолютным путём в `isCacheOutputValid` (ожидается `false`/перезапуск задачи, а не запись/чтение вне `extracted/`).
- Нет тестов на переполнение/DoS: огромный `cache.json`/`pack.json`/`games-configs/*.json`, >100 000 ROM/записей, TOCTOU `stat.size`→`readFile`.
- Нет реального CLI-теста `SIGINT`/`SIGTERM` (TD-107) и теста таймаута/зависшего дочернего процесса (TD-108), а также убийства внучатых процессов.
- Нет теста на параллельный запуск двух `process-all` на один workspace (задокументировано как ограничение, но гонка кэша/отчёта/выходов не проверяется).
- Нет теста на `--output`/`--cache`, указывающие на существующий игровой артефакт (`extracted/<game>/remake/pack.json`), чтобы зафиксировать/запретить перезапись пользовательским путём.

## Повторная проверка (2026-12-28, после исправлений)

**Итоговый вердикт: APPROVE.** P0/P1 по-прежнему нет; все P2 из первичного аудита закрыты либо перенесены в реестр `docs/tech-debt.md` (TD-108, TD-111, TD-112). Остаточный незначительный P2-нюанс в санитизации (см. ниже) не блокирует: он достижим только при редкой не-ENOENT ошибке `lstat` на локальном файле и не даёт выхода за пределы workspace.

### Проверка исправлений

- **P2-1 (санитизация абсолютных путей) — исправлено в основном.**
  - `src/index.ts:678-694` (`sanitizeQueueMessage`): теперь редактирует `workspaceRoot`, его `canonicalizePathSync`, `process.cwd()` и его realpath (сортировка по длине — сначала длинные), затем вырезает абсолютные Windows-пути (`[A-Za-z]:\\...`) и POSIX-пути (`(^|[\s"'(=])/(...)+`), чистит control-символы, ограничивает 1024 символами.
  - `src/index.ts:849-858`: ошибки `resolveExistingInsideWorkspace` в `runTask` обёрнуты в `sanitizeQueueMessage(..., workspaceRoot)` до проброса в движок (значит, в `normalizeErrorText`/отчёт попадает уже очищенный текст).
  - `src/index.ts:953-961`: общий `catch` `runProcessAllCommand` санитизирует `error.message` перед печатью.
  - `queueChildFailure` (`:696-710`) использует обновлённый `sanitizeQueueMessage`, поэтому хвосты stderr/stdout дочерних процессов теперь режутся и по абсолютным путям вне workspace.
  - **Остаточный нюанс (не блокирующий):** `assertQueueOutputFiles` (`src/index.ts:712-724`, вызовы `:874`/`:887`) при `lstat` с ошибкой не-`ENOENT` (например, `EACCES`/`EPERM`) пробрасывает исходную системную ошибку с абсолютным путём, а `runTask` оборачивает только `resolveExistingInsideWorkspace`. Такой текст пройдёт через `normalizeErrorText` движка без redactions и может попасть в `report.json`/консоль. Рекомендация: обернуть всё тело `runTask` (или пробрасывать ошибки через `sanitizeQueueMessage`) либо передать redactions в движок; можно добавить в TD-111 как отдельный подпункт. Вектор узкий (локальная не-ENOENT ошибка доступа к файлу в `extracted/`), поэтому P2 не блокирует.
- **P2-5 (symlink `workspace/roms`) — исправлено.**
  - `services/extractor/src/core/process-queue.ts:143-152`: перед `stat`/`realpath` выполняется `fs.lstat(romsRoot)` и `isSymbolicLink()` → `ProcessQueueError("workspace/roms must not be a symlink")`; `ENOENT` по-прежнему даёт пустой список. Junction на Windows `lstat` также видит как symbolic link; последующая проверка `realpath` внутри `realWorkspace` сохранена (`:161-164`).
  - Тест `tests/process-queue.test.ts:485-496` создаёт symlink/junction `workspace/roms` внутри workspace и ожидает `/must not be a symlink/`; при невозможности создать symlink (ограничения ОС) тест корректно пропускается через `return`.
- **P2-2, P2-3 — перенесены в реестр.**
  - `docs/tech-debt.md:180` — **TD-111** (лимиты чтения `cache.json`/`linked-core.json`/`exact-core.json`/`pack.json`/`games-configs/*.json`, лимит записей discovery, TOCTOU `stat.size`→`readFile`).
  - `docs/tech-debt.md:181` — **TD-112** (TOCTOU realpath предков в `writeFileAtomic` между стартом и `persist`/`rename`).
  - Счётчики реестра обновлены (hardening 29, всего 110), записи не дублируются; ссылки на `security-190348` корректны.
- **P2-4 — остаётся в реестре.**
  - `docs/tech-debt.md:177` — **TD-108** дополнен: нет таймаута у `runQueueChild` и `child.kill()` не убивает внучатые процессы (например, r2); источник — аудит 15.1 и `security-190348 (P2-4)`. `runQueueChild` (`src/index.ts:648-676`) не менялся, что соответствует переносу в реестр.
- **Доки/история:** `docs/history.md` перечисляет TD-111/TD-112 и исправления по безопасности (санитизация путей, запрет symlink `workspace/roms`); `knowledge/process-queue.md` ограничений не искажает.

### Гейты повторной проверки

| Гейт | Результат | Суть |
| --- | --- | --- |
| `npm test` | pass (по данным родительской сессии) | 1181 passed / 16 skipped (+1 тест на symlink `workspace/roms`) |
| `npm run typecheck` | pass (по данным родительской сессии) | — |
| `npm run build` | pass (по данным родительской сессии) | — |
| `npm run docs:check` | pass (по данным родительской сессии) | — |
| `npm run check:boundaries` | pass (первичная проверка; изменений границ нет) | 13/13 |

### Итог

Все P2 первичного отчёта `security-opencode-20261228-190348.md` либо исправлены (P2-1, P2-5), либо зарегистрированы в `docs/tech-debt.md` (P2-2 → TD-111, P2-3 → TD-112, P2-4 → TD-108). Блокирующих P0/P1 нет. **Вердикт: APPROVE.**
