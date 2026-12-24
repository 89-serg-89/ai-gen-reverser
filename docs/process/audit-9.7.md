# Аудит этапа ROADMAP 9.7 — корпусный прогон ROM (corpus)

Дата: 2026-12-23. База: efdadc3 (этап 9.6), изменения в рабочем дереве не закоммичены.
Проверки: npm run typecheck — успешно; npm run build — успешно; npm test — 62 файла passed / 1 skipped, 797 тестов passed / 14 skipped; точечно tests/corpus.test.ts — 23 passed, tests/corpus.test.ts + tests/boundaries.test.ts — 29 passed.

## Вердикт

APPROVE (замечания P2, не блокируют этап). Этап 9.7 реализован в рамках философии проекта: services/extractor/src/oracle/corpus.ts — dev/диагностический инструмент Extractor; отчёт rom-corpus v1 версионирован и валидируется zod с кросс-инвариантами; ROM/отчёты/артефакты остаются в gitignored workspace/extracted/ и workspace/traces/. Оракул Genesis Plus GX не попал в зависимости, lock, Dockerfile или продукт; новых ROM/ассетных/лицензированных байтов в репозитории нет, синтетические ROM генерируются кодом. Границы сервисов и запрет ROM-полей вне Extractor не нарушены. Замечания — P2 (path-guard/symlink для артефактов, обход workspace/roms, UX --frames 1, память при 600 кадрах, тихий игнор artifacts.oracle без compareOracle).

## Сильные стороны

1. Границы и лицензии соблюдены. oracle/corpus.ts живёт только в Extractor, экспортируется через oracle/index.ts; tests/boundaries.test.ts проверяет наличие модуля и отсутствие romdev-core-gpgx в зависимостях/локе/браузерных пакетах. Проверено вручную: romdev-core-gpgx отсутствует в package.json, package-lock.json, Dockerfile, docker-compose.yml, манифестах packages/*/services/*; workspace/oracle/, workspace/roms/, workspace/extracted/, workspace/traces/ в .gitignore.
2. Отчёт как контракт. CorpusReport v1 (schemaVersion:1, format:"rom-corpus") с zod-схемой, validate/parse/parseJson, computeCorpusReportHash и superRefine-инвариантами (монотонность стадий, highest, failure↔emulator, read-error/emulator-error ↔ emulator === null, строгий порядок кадров, совпадение summary/byKind/оракульных счётчиков, уникальность id). Самопроверка parseCorpusReport(report) перед возвратом ловит рассинхрон.
3. Честная классификация и ограничения. classifyCorpusRun — чистая детерминированная функция по VDP-кадрам/вводу; ограничения (эвристика, статичный экран = меню, зависимость gameplay от окна ввода, 3-кнопочный байт, отдельный прогон --oracle-frames) явно задокументированы в knowledge/corpus.md, AGENTS.md, README.md, ROADMAP.md.
4. Устойчивость корпуса. Ошибки чтения/эмулятора не роняют прогон, а попадают в запись как read-error/emulator-error с emulator: null; ошибки/отсутствие оракула деградируют в warning; CLI проверяет опции и пути (--output/--artifacts только внутри workspace/extracted/, --cache-dir через resolveOracleCacheDir, ROM/--manifest только внутри workspace, symlink-проверки на чтении).
5. Артефакты и тесты. PNG кадров-вех, HardwareTrace, differential-bench.json, эталонные oracle-frame-*.png/oracle-trace.json пишутся только по запросу; тесты покрывают чистую классификацию (включая событие на кадре 0 и пустое событие), manifest, синтетику, ошибки чтения/эмулятора, подмену отчёта, внедрённый оракул, артефакты, CLI и локальный Dune (skipIf).

## Проблемы P0/P1/P2

### P0

Нет.

### P1

Нет.

### P2

1. services/extractor/src/oracle/corpus.ts:1213-1227, 1287-1292 — запись артефактов не защищена path-guard'ом на уровне API и подкаталога записи.
   Суть: CLI валидирует --artifacts через resolveExtractedOutputPath (src/index.ts:489-490), но runCorpus принимает произвольный artifacts.dir и делает mkdir/writeFile без проверки, что каталог внутри workspace/extracted/; существующий <artifacts.dir>/<entryId> или файл emulator-frame-<n>.png может быть симлинком — writeFile пойдёт по нему наружу. Проверка target.startsWith(entryDir + path.sep) защищает только от лексического "..", не от symlink/junction.
   Почему важно: инвариант проекта — инструменты пишут только внутри workspace с проверкой symlink/realpath. Сейчас инвариант держится на CLI-обёртке, а не на модуле.
   Фикс: в runCorpus валидировать artifacts.dir (resolveRealPath внутри realpath workspace/extracted либо обязательный резолвер), перед writeFile проверять lstat(target) (существующий симлинк/каталог — ошибка) и realpath родителя; в тестах использовать временный workspace/extracted либо явный резолвер для API.

2. src/index.ts:548-561 — --include-local обходит workspace/roms без проверки корня на симлинк.
   Суть: walk вызывает fs.readdirSync на path.join(getWorkspaceRoot(), "roms"); если workspace/roms — симлинк/джанкшн наружу, перечисляются имена внешних файлов (попадают в romPath/id/отчёт). Байты не читаются (resolveExistingInsideWorkspace отклонит escape → read-error), но имена внешних файлов и симлинкнутые подкаталоги перечисляются.
   Почему важно: общая политика symlink-guard'ов проекта; директория-источник не проверяется, в отличие от файлов ROM.
   Фикс: до walk проверить realpath(workspace/roms) внутри workspace (или lstat + запрет симлинка), внутри walk пропускать child.isSymbolicLink() и проверять realpath каждой директории перед рекурсией.

3. services/extractor/src/oracle/corpus.ts:437-439 vs src/index.ts (--frames 1..600) — corpus --frames 1 с синтетикой всегда падает.
   Суть: CLI и runCorpus допускают frames = 1, но buildSyntheticCorpusEntries с набором по умолчанию всегда включает menu-gameplay и бросает "synthetic menu-gameplay requires at least 2 frames". Валидная по документации команда corpus --frames 1 завершается ошибкой с неочевидной причиной.
   Почему важно: противоречие документации (frames 1..600) и UX; тесты проверяют только --frames 0 и ошибку at least 2 frames на API.
   Фикс: явно требовать --frames >= 2 при включённой синтетике с понятным сообщением либо генерировать menu-gameplay при frames === 1 с событием на кадре 0/без него (или исключать программу из набора по умолчанию), синхронизировать документацию.

4. services/extractor/src/oracle/corpus.ts:1346, 1355, 1371 — память на больших корпусах.
   Суть: для каждой записи запрашиваются и удерживаются в памяти RGBA VDP-кадры всех frames (до 600; кадр 320x224x4 = 286720 байт, в base64 ~382 КБ, до ~170-230 МБ на запись), затем из них считаются SHA-256. CLI также предварительно читает все локальные ROM в массив entries до прогона.
   Почему важно: для большого локального корпуса возможен заметный пик памяти/OOM, хотя в отчёт идут только 32-байтные хеши.
   Фикс: хешировать кадр сразу при получении/снижать captureVdpFrames до нужного окна либо стримить прогон без предзагрузки всех ROM; ограничить MAX_CORPUS_FRAMES для корпусного режима/предупреждать о памяти.

5. services/extractor/src/oracle/corpus.ts:1466 — artifacts.oracle: true при compareOracle: false молча игнорируется.
   Суть: CLI запрещает --oracle-frames без --oracle, но API-вызов runCorpus({ entries, artifacts: { dir, oracle: true } }) без compareOracle не даёт ни артефактов оракула, ни warning/ошибки.
   Почему важно: молчаливый no-op в контракте API; вызывающий может считать эталонные кадры сохранёнными.
   Фикс: валидировать в начале runCorpus: artifacts?.oracle && !compareOracleDefault → ошибка (или warning в topWarnings).

## Пробелы тестов

- Нет тестов на symlink-escape артефактов: существующий симлинк <artifacts>/<id>/emulator-frame-*.png или artifacts.dir вне workspace/extracted/ на уровне API runCorpus (CLI-путь проверяется только тестом outside.txt для --output).
- Нет теста corpus --frames 1 (сейчас падает на синтетике) и --frames 1 --no-synthetic с ROM.
- Нет теста --include-local при симлинк-корне/подкаталоге workspace/roms и при наличии скрытых/не-ROM файлов.
- Нет CLI-теста --oracle/--oracle-frames/--trace с реальным или подменённым оракулом (артефакты оракула покрыты только API-инъекцией runOracle); CLI-путь compareOracle && !isOracleAvailable() не тестируется.
- Нет теста --rom (успешный, дубликат id, отсутствующий ROM/escape) — покрыт только --manifest и --include-local.
- Нет теста --region pal (передача региона в эмулятор/оракул и в отчёт) и --manifest с kind: "homebrew" + фактическим чтением файла.
- Нет негативного теста emulator-error с emulator !== null в validateCorpusReport (для read-error есть).
- Нет теста на предупреждение parity для start/select/x/y/l/r в runCorpus.

## Юридические / граничные проверки

- ROM/ассеты/извлечённые данные не добавлены: git status — только текстовые файлы (AGENTS.md, README.md, ROADMAP.md, package.json, services/extractor/src/oracle/index.ts, src/index.ts, tests/boundaries.test.ts, новые knowledge/corpus.md, services/extractor/src/oracle/corpus.ts, tests/corpus.test.ts). Бинарных/ROM-файлов нет.
- Синтетические ROM в corpus.ts генерируются детерминированно (буфер 64 КБ, заголовок SEGA GENESIS/(C)SYNTHETIC 9.7, 68k-код); реальные байты игр не коммитятся. Dune/локальные ROM читаются только из gitignored workspace/roms/, тесты без ROM скипаются.
- Внешний оракул romdev-core-gpgx (некоммерческая лицензия) не входит в манифесты/лок/Dockerfile/продукт; импорт оракула только из services/extractor/src/oracle/; tests/boundaries.test.ts проверяет границы и отсутствие пакета в зависимостях и локе. Желательно (не блокирует) добавить в boundaries.test.ts явную проверку Dockerfile/docker-compose.yml и devDependencies экстрактора на romdev-core-gpgx.
