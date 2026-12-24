# Аудит Этапа 9.6 (дифференциальный стенд «эмулятор vs эталон») — ai-gen-reverser

- **Дата:** 2026-12-23 14:03
- **HEAD:** `13ee953` («этап 9.5»); аудит **рабочего дерева** (изменения не закоммичены): новые `services/extractor/src/oracle/differential-bench.ts`, `tests/differential-bench.test.ts`, `knowledge/differential-bench.md`; изменены `services/extractor/src/oracle/index.ts`, `src/index.ts`, `package.json`, `tests/boundaries.test.ts`, `AGENTS.md`, `README.md`, `ROADMAP.md`, `knowledge/emulator.md`, `knowledge/oracle.md`.
- **Проверки:**
  - `npm run typecheck` — чисто;
  - `npm test` — **61 файл passed / 1 skipped (62)**, **769 тестов passed / 14 skipped (783)**;
  - целевой прогон `tests/differential-bench.test.ts` — **15/15 passed**, включая реальный Dune-прогон с локальным оракулом и CLI-тесты (оракул в этом окружении установлен);
  - `npm run build` в этом аудите не перезапускался (заявлен зелёным main-агентом; typecheck по исходникам и тесты на `dist` зелёные).
- **Юридическая проверка/чистота git:** в рабочем дереве только исходники, тесты и документация; ROM/PNG/WAV/PCM/дампов байтов нет. Тестовый синтетический ROM (`buildLoopRom`) использует только вымышленные строки `(C)TEST 2026.DEC`; реальные ассеты не коммитятся. Эталонный пакет `romdev-core-gpgx` отсутствует в `package.json`/`package-lock.json`/`Dockerfile`; `workspace/traces/` и `workspace/oracle/` остаются в `.gitignore` (проверяется `tests/boundaries.test.ts:325-327`). Кэш хранит производные RAM/PCM только в gitignored `workspace/traces/`, отчёт содержит только SHA-256/размеры/метрики (без base64-данных и байтов ROM). В `knowledge/differential-bench.md`/`knowledge/oracle.md` лицензия Genesis Plus GX указана как dev-only/non-commercial, без вложения кода или ассетов.

## Вердикт

**Этап 9.6 реализован в заявленном объёме и корректно вписан в архитектуру:** дифференциальный стенд живёт только в `services/extractor/src/oracle/` и корневом CLI-роутере, не проникает в `contracts`/`runtime`/`sdk`/`studio`/`builder` и браузерную сборку; ROM/`--input`/`--output`/`--cache-dir` проходят path-guard, кэш пишется атомарно в gitignored `workspace/traces/` и валидируется zod-схемой с base64↔size↔SHA-256; отчёт `differential-bench` v1 покрывает первый расходящийся кадр, RAM-diff и PCM-дифф с выравниванием, а тесты (включая реальный Dune и CLI) зелёные. Критичных P0/P1 нет; есть **7 P2** (сопоставление звуковых чанков по индексу после фильтрации, непинованная identity оракула в кэше, неполные инварианты схемы отчёта, завышенный/неограниченный `maxSteps`, глобальный special-case в CLI с `setRomPath(undefined)`, неиспользуемый `duneAvailable`/тихий `return` в Dune-тесте, неоднозначная база относительного `--cache-dir`). Их желательно закрыть до корпусного прогона 9.7, но они не блокируют приёмку шага.

## Сильные стороны

1. **Границы и отсутствие протечки в продукт.** `differential-bench.ts` импортирует только `contracts` (browser-safe хелперы), `core/m68k-emulator` и соседний `oracle/headless-oracle`; оракул-пакет по-прежнему грузится только из Extractor. `tests/boundaries.test.ts:305-348` расширен проверкой наличия модуля и отсутствия оракула в зависимостях/импортах продуктовых пакетов; `tests/boundaries.test.ts:325-327` фиксирует `workspace/traces/` в `.gitignore`.
2. **Юридическая чистота и безопасность данных.** В репозиторий не попали ROM/ассеты/дампы; кэш (`oracle-trace-cache` v1) содержит только хеши/размеры и производные RAM/PCM в игнорируемом каталоге; отчёт в `workspace/extracted/` не содержит бинарных base64-данных; эталон не входит в манифесты/лок/Dockerfile.
3. **Path-guard и CLI-безопасность.** ROM и `--input` читаются только через `resolveExistingInsideWorkspace`, `--output` — через `resolveExtractedOutputPath` с проверкой `.json`, `--cache-dir` — через `resolveOracleCacheDir` (лексическая + realpath-проверка только внутри `workspace/traces`); `useCache:false`/`--no-cache` не читает и не пишет кэш.
4. **Детерминизм и строгая валидация кэша.** Ключ кэша — SHA-256 канонического JSON с пином `ORACLE_SPEC` (ROM/кадры/нормализованный ввод/снимки); запись атомарная (tmp+rename); битый/несовпавший файл не роняет стенд, а даёт warning и перезапуск оракула; `oracleResultToTraceData` проверяет WAV-заголовок, длины и SHA-256 PCM.
5. **Чистые функции + внедрение зависимостей + реальная проверка.** `diffRamBytes`/`diffAudioPcm`/`compareFrameDigests`/`normalizeDifferentialSnapshotFrames` тестируемы без оракула; 15 тестов покрывают юнит-уровень, injected-deps сценарий miss→hit→битый→повтор, реальный Dune-прогон и CLI-валидацию аргументов; документация (`knowledge/differential-bench.md`, `knowledge/oracle.md`, `README.md`, `ROADMAP.md`, `AGENTS.md`) синхронизирована с кодом.

## Проблемы

### P0

Нет.

### P1

Нет.

### P2

1. **Покадровое сопоставление звука эмулятора индексируется плотным массивом после фильтрации нулевых чанков.**
   - **Где:** `services/extractor/src/oracle/differential-bench.ts:1220-1231` (`emulatorSoundChunks` выбрасывает `pcmFrames <= 0`), `:1264-1288` (`const ourChunk = ourChunks[frame]`), при этом оракульные `soundFrames` ищутся по фактическому номеру кадра (`oracleSoundByFrame.get(frame)`).
   - **Суть:** на штатном прогоне (baseline-кадр эмулятора 0 пустой, далее по чанку на кадр) индексы совпадают, но если у эмулятора появится нулевой промежуточный чанк (ранняя остановка/`halt`/нулевой захват на кадре) или финальный частичный чанк с тем же `frame`, плотный индекс сдвигает последующие кадры относительно оракула; отчёт покажет ложные расхождения звука по кадрам (общий PCM-diff при этом остаётся корректным).
   - **Почему важно:** стенд позиционируется как источник метрик для 9.7; сдвиг покадровых PCM-хешей даст неверную диагностику первого расходящегося звукового кадра на ROM с ранним STOP/нестандартным таймингом.
   - **Фикс:** строить `Map<number, chunk>` по `frame` (`delta.frame - 1` для эмулятора, с явной обработкой baseline/финального частичного чанка) вместо индексации отфильтрованного массива; либо не фильтровать, а хранить `null` для нулевых кадров; добавить тест с нулевым промежуточным чанком.

2. **Валидация кэша не привязывает `result.oracle` к пину `ORACLE_SPEC`.**
   - **Где:** `services/extractor/src/oracle/differential-bench.ts:280-290, 292-310, 411-451` (`validateOracleTraceCache` проверяет `cacheKey`, ROM/кадры/снимки, но не сверяет identity оракула с пином); ключ `:502-525` включает только `ORACLE_SPEC`, но не `result.oracle`.
   - **Суть:** файл кэша с валидным `cacheKey` от текущего запроса может содержать произвольные `result.oracle` (`id/engine/packageVersion/libraryVersion/apiVersion/wasmSha256/glueSha256`), не совпадающие с зафиксированным пином; проверки это пропустят, и отчёт покажет недостоверную identity эталона.
   - **Почему важно:** кэш — доверенный локальный артефакт, но отчёт 9.6/9.7 используется как доказательство сверки с конкретным пином; расхождение метаданных оракула в отчёте искажает аттестацию результата.
   - **Фикс:** в `superRefine` `oracleTraceCacheEntrySchema` сравнить `result.oracle` с ожидаемыми значениями из `ORACLE_SPEC` (id/engine/package version/library version/api/wasm/glue) и отклонять несовпадение; добавить негативный тест.

3. **`validateDifferentialReport` проверяет только длины массивов и не проверяет кросс-полевые инварианты отчёта.**
   - **Где:** `services/extractor/src/oracle/differential-bench.ts:1550-1572`.
   - **Суть:** схема принимает отчёт, где `frames.entries` идут не по порядку/вне диапазона, `compared`/`matched` не соответствуют `entries`, `firstDivergence` не совпадает с первой `match:false` записью, `ram.snapshots` не совпадают с `config.snapshotFrames`, `ram.firstDivergentFrame`/`audio.firstDivergingFrame` противоречат snapshots/frames, `cache.hit` и `cache.written` одновременно `true`, `config.frames` не равно `frames.requested` и т.п.
   - **Почему важно:** отчёт версионируемый (`schemaVersion: 1`) и будет потребляться корпусным прогоном 9.7; слабая валидация пропустит повреждённый/подделанный JSON как валидный артефакт и сломает пороги/статистику позже.
   - **Фикс:** усилить `superRefine`: проверить `config.frames === frames.requested`, последовательность/уникальность `frame` в `entries` и `audio.frames`, равенство `compared`/`matched` подсчёту, соответствие `firstDivergence`/`firstDivergentFrame`/`firstDivergingFrame`, соответствие кадров RAM-снимков `config.snapshotFrames`, несовместимость `cache.hit && cache.written`; покрыть негативами.

4. **Завышенный дефолтный лимит шагов эмулятора и неограниченный `--max-steps`.**
   - **Где:** `services/extractor/src/oracle/differential-bench.ts:1661-1663, 1713` (`maxSteps: options.maxSteps ?? Math.max(5_000_000, frames * 1_000_000)`), `src/index.ts:1424-1427` (CLI принимает любое положительное целое без верхней границы); API допускает `MAX_DIFFERENTIAL_FRAMES = 100000` (`:40`) при CLI-лимите 1..600.
   - **Суть:** при `frames=600` дефолт даёт до 600 млн синхронных шагов эмулятора (потенциально минуты/часы зависания CLI), а `--max-steps` не ограничен сверху; другие CLI-команды используют заметно меньший расчёт (например, `frames * 50000` с жёстким потолком). Для API `frames=100000` размеры массивов отчёта/кэша тоже не лимитированы разумным CLI-диапазоном.
   - **Почему важно:** dev-инструмент может надолго блокировать процесс/CI при опечатке; ожидаемая нагрузка на кадр (~128 тыс. тактов M68k) далеко ниже 1 млн инструкций на кадр.
   - **Фикс:** ограничить дефолт разумной оценкой (например, `frames * 100000` с потолком как в `render-vdp`/`hardware-trace`), валидировать верхнюю границу `maxSteps` в API и CLI (например, ≤50 млн), задокументировать/согласовать лимит кадров API и CLI.

5. **CLI `diff-bench` вставлен как глобальное исключение и вызывает `setRomPath` с `undefined` при отсутствии ROM.**
   - **Где:** `src/index.ts:735-741` (`if (!romPath && command !== "diff-bench")`, затем безусловный `sharedContext.setRomPath(romPath)`), `:1380-1387` (собственная проверка `!romPath` внутри case).
   - **Суть:** при вызове `diff-bench` без ROM (сценарий Usage-теста) в `sharedContext.romPath` (тип `string`, `shared-context.ts:4,22`) записывается `undefined`, после чего case завершается ошибкой; также нарушается единый паттерн команд, не требующих ROM (`oracle`, `web`, `play` обрабатываются до общего guard). Сейчас безвредно, но хрупко при развитии `setRomPath`/контекста.
   - **Фикс:** вынести обработку `diff-bench` до общего `if (!romPath ...)` (рядом с `oracle`/`web`) или сначала проверять наличие ROM, и только затем вызывать `setRomPath`; вернуть общий guard `if (!romPath)` без исключений.

6. **Неиспользуемая переменная `duneAvailable` и тихий `return` в Dune-тесте.**
   - **Где:** `tests/differential-bench.test.ts:45` (`const duneAvailable = oracleAvailable && fs.existsSync(DUNE_PATH)` не используется), `:833-835` (`describe.skipIf(!oracleAvailable)` + `if (!fs.existsSync(DUNE_PATH)) return;`).
   - **Суть:** при установленном оракуле, но отсутствующем Dune ROM тест не помечается skipped, а молча проходит как успешный; в отчёте CI/тестов реальная интеграция может выглядеть выполненной, хотя её не было. `duneAvailable` существует, но не задействован.
   - **Фикс:** `describe.skipIf(!duneAvailable)` (или `it.skipIf(!duneAvailable)`) и убрать ранний `return`; аналогично проверить ветку CLI-теста с реальным оракулом.

7. **Непоследовательная база относительного `--cache-dir` и неясная документация.**
   - **Где:** `services/extractor/src/oracle/differential-bench.ts:533-540` (`cacheDir` относительно `workspaceRoot`), при этом `--input` резолвится относительно `cwd` (`resolveExistingInsideWorkspace`), а `--output` — с fallback `workspaceRoot`/cwd; `knowledge/differential-bench.md:78-80`, `README.md` (новая секция 9.6) описывают `--cache-dir` как «только внутри `workspace/traces/`» без указания базы.
   - **Суть:** пользователь, по аналогии с `--input workspace/scripts/input.json`, передаст `--cache-dir workspace/traces/custom` — получится `workspace/workspace/traces/custom` и отказ «inside workspace/traces»; при `--cache-dir traces/custom` работает, хотя выглядит как путь относительно cwd.
   - **Почему важно:** это не дыра в безопасности (guard срабатывает), но регулярная ошибка UX и ложные отказы CLI.
   - **Фикс:** либо документировать/принимать оба варианта (резолвить относительно cwd и проверять `isInside(tracesRoot, ...)`), либо явно писать в справке/`knowledge`, что `--cache-dir` задаётся относительно корня workspace (`traces/...`); добавить CLI-тест с `--cache-dir` внутри `workspace/traces`.

## Пробелы тестов

- **CLI `diff-bench`:** не покрыты `--input` (валидный скрипт, битый JSON, путь вне `workspace/`), `--cache-dir` (внутри `workspace/traces/` с записью/переиспользованием кэша, вне `workspace/traces/` с отказом), `--output` без `.json`/в `extracted` с symlink-escape, `--max-steps` (невалидный/верхняя граница), `frames > 600`/нецелое, `--snapshot` с дублями/не по порядку/вне диапазона, реальный оракул с `--region pal` и `--input`, повторный CLI-запуск с hit кэша.
- **Кэш:** нет теста реального symlink/junction-escape для `resolveOracleCacheDir` (проверяются только лексические пути), чтения кэш-файла через symlink, размера/формата base64 (кроме checksum), несоответствия `result.oracle` пину (P2-2), несоответствия числа/порядка snapshots запросу, ошибки записи/очистки tmp-файла, гигантского/битого JSON.
- **`oracleResultToTraceData`:** не покрыты ошибки (отсутствует WAV/PCM, битый RIFF, усечённый WAV, mismatch SHA-256 PCM, отсутствие RAM base64 у снимка, неподдерживаемый `schemaVersion`, расхождение snapshot-кадров/ROM SHA).
- **Аудио/сопоставление:** нет тестов на нулевой промежуточный PCM-чанк эмулятора (P2-1), раннюю остановку эмулятора/`missing-emulator`/`missing-oracle` статусы RAM, отрицательный лаг/нулевой `maxLagSamples`, полностью тихий поток (`windowFrames = 0`), финальный частичный чанк с повторным `frame`.
- **Валидация отчёта:** нет негативов на нарушение инвариантов (`firstDivergence` vs `entries`, `compared`/`matched`, `ram.firstDivergentFrame`, `audio.firstDivergingFrame`, `cache.hit && cache.written`, несоответствие кадров `config.snapshotFrames`) — P2-3.
- **Реальный Dune-прогон:** ассерты слабые (только валидность, счётчики и статусы `compared`; не проверяются первый расходящийся кадр/размеры, `differingBytes` RAM, RMS/lag/выравнивание, заявленные в `knowledge/emulator.md`/ROADMAP цифры 120 кадров); нет повтора с `useCache:false` на детерминизм и нет теста на пропуск при отсутствии Dune ROM (сейчас тихий `return`, P2-6).
- **Лимиты/производительность:** не проверяются верхняя граница `maxSteps`/`frames` API и CLI, а также поведение при `frames=600` (P2-4).
