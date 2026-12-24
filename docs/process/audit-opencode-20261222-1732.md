# Повторный аудит ai-gen-reverser — закрытие P0/P1, Этап 8 и Этап 9.1

- **Дата:** 2026-12-22 17:32
- **HEAD:** `5b1269e` («этап 8.6»); аудит рабочего дерева относительно HEAD: правки P0/P1 и Этапа 9.1 находятся в рабочем дереве и **ещё не закоммичены** (`git status --short`: 12 изменённых файлов + новые пути `docs/audit-opencode-20261222-1707.md`, `knowledge/oracle.md`, `scripts/fetch-oracle.mjs`, `services/extractor/src/oracle/`, `tests/oracle.test.ts`).
- **Проверки (рабочее дерево):**
  - `npm run typecheck` — чисто;
  - `npm run build` — чисто;
  - `npm test` — **55 файлов passed / 1 skipped (56)**, **558 тестов passed / 14 skipped (572)**. Интеграционные тесты оракула реально выполнялись и прошли, так как в локальном gitignored `workspace/oracle/` установлен закреплённый dev-пакет; пропущены r2/golden/ROM-зависимые сьюты (как в CI);
  - `npm run check:boundaries` — **6/6 passed** (1 файл).
- **Юридическая проверка git:** в HEAD 208 отслеживаемых файлов, бинарных ROM/ассетов/эталонного WASM среди них нет. Новые файлы Этапа 9.1 — только текстовый код/документация/скрипт загрузки с URL, integrity-хешами и SHA-256 (без байтов движка и без копирования текста лицензии). Локально установленный `workspace/oracle/romdev-core-gpgx/` (включая `genesis_plus_gx_libretro.wasm` ~2.9 МБ) игнорируется git (`git check-ignore`: `.gitignore:40` для `workspace/oracle/`, `:41` `workspace/reference/`, `:42` `workspace/traces/`) и отсутствует в индексе.

## Вердикт

**P0 и P1 предыдущего аудита (`docs/audit-opencode-20261222-1707.md`) в рабочем дереве действительно устранены.** `romdev-core-gpgx` удалён из зависимостей, `package-lock.json` и Docker-образа (в HEAD `package-lock.json`/`services/extractor/package.json` его также не содержат, локальный `node_modules/romdev-core-gpgx` отсутствует), а сам эталон вынесен во внешний dev-инструмент: `services/extractor/src/oracle/*`, `scripts/fetch-oracle.mjs`, установка в gitignored `workspace/oracle/` с проверкой integrity/shasum/хешей и альтернативой `ORACLE_PACKAGE_PATH`, без попадания движка в продукт, статическую сборку и Remake Pack. Prototype pollution в `Project`/`assembleRemakePack` закрыта: зарезервированные сегменты (`__proto__`, `constructor`, `prototype`) запрещены в `dataPathSchema`/`parseDataPath`, JSON-значения проверяются рекурсивно (`isSafeProjectJsonValue`), `setAtPath`/`patchAtPath`/`deleteAtPath`/`deepMerge` используют `Object.hasOwn` и отклоняют reserved-ключи; регрессионные тесты подтверждают отсутствие мутации `Object.prototype`. **Этап 8 (8.1–8.6)** по-прежнему подтверждён кодом и зелёными проверками, в ROADMAP отмечен как реализованный (уточнение T1 корректно), **Этап 9.1 реализован** в объёме ROADMAP/AGENTS: зафиксированы версия/upstream commit/лицензия/хеши (`oracle-spec.ts`), zod-скрипт ввода (`oracle-input.ts`), headless-запуск libretro WASM с детерминированными SHA-256 кадров/памяти/звука, PNG/WAV и снимками (`headless-oracle.ts`), CLI `oracle` с path-guard (`src/index.ts`), документация (`knowledge/oracle.md`, AGENTS/README/ROADMAP), `tests/oracle.test.ts` с `skipIf` и проверками границ. Критичных замечаний нет; остаются только неблокирующие P2 (часть — не исправленные P2 прошлого аудита, часть — новые мелочи 9.1) и пробелы тестов.

## Сильные стороны

1. **Юридическая и архитектурная граница эталона выдержана:** движок Genesis Plus GX (non-commercial) не входит ни в `package.json`/`package-lock.json`/`Dockerfile`, ни в `dist/`, ни в Runtime/SDK/Contracts/Studio/Builder; в репозитории только спецификация с хешами и Node-обёртка, сам WASM грузится локально в gitignored `workspace/oracle/` через `npm run oracle:install` с проверкой SHA-512 integrity, SHA-1 shasum и SHA-256 wasm/glue либо через `ORACLE_PACKAGE_PATH`. В `AGENTS.md`/README/ROADMAP/`knowledge/oracle.md` граница явно задокументирована.
2. **Защита `Project` от prototype pollution сделана в двух контурах:** схема (`contracts/src/project.ts` — рекурсивная проверка JSON-значений, reserved-сегменты в путях, `projectJsonObjectSchema` для `new.definition`) и defense-in-depth в сборщике (`remake-assemble.ts` — `Object.hasOwn`, запрет reserved-ключей в `parseDataPath`/`setAtPath`/`patchAtPath`/`deleteAtPath`/`deepMerge`, собственные ключи в `deepMerge`). Регрессионные тесты проверяют и отклонение проекта, и отсутствие загрязнения `Object.prototype`.
3. **Этап 9.1 даёт пригодный для будущих 9.5–9.7 детерминированный эталон:** `runOracle` возвращает SHA-256 по каждому кадру, PNG/WAV по запросу, снимки RAM/VRAM/state (с base64 только по запросу), поддерживает скриптованный ввод RetroPad и валидирует параметры; тесты подтверждают побайтовое совпадение двух прогонов, round-trip PNG и WAV, влияние ввода на RAM, а также локальный прогон Dune на 64 кадра (320×224, звук).
4. **Границы и отсутствие утечек закреплены тестом:** `tests/boundaries.test.ts` проверяет отсутствие `romdev-core-gpgx` в зависимостях пакетов и в `package-lock.json`, наличие правил `.gitignore`, отсутствие импортов/упоминаний оракула в Contracts/Runtime/SDK/Studio/Builder; отдельно добавлена проверка, что браузерные пакеты не импортируют `@ai-gen-reverser/contracts/node/*` (P2 прошлого аудита).
5. **Документация и CLI синхронизированы с реализацией:** `oracle --status` печатает пин/лицензию/статус (`Pin: ok|MISMATCH`, код 1 при расхождении), запуск читает ROM/`--input` только из `workspace/` (path-guard + realpath) и пишет JSON-трассу только в `workspace/extracted/`; AGENTS/README/ROADMAP описывают команды и ограничения 9.1 без завышенных обещаний (кроме мелких деталей ниже).

## Проблемы

### P0

Нет. Проверено в рабочем дереве относительно HEAD `5b1269e`:

- `services/extractor/package.json` и корневой `package.json` не содержат `romdev-core-gpgx`; `package-lock.json` не изменён и не содержит `romdev-core-gpgx` (проверено `git diff` и `Select-String`); `Dockerfile` не устанавливает и не копирует оракул или `workspace/`; `node_modules/romdev-core-gpgx` отсутствует.
- `tests/boundaries.test.ts:306-348` автоматически проверяет отсутствие пакета в зависимостях всех workspace-пакетов и в `package-lock.json` и наличие `workspace/oracle/`, `workspace/reference/`, `workspace/traces/` в `.gitignore`.
- `workspace/oracle/` существует только локально, игнорируется git и содержит `ORACLE-NOTICE.txt` с версией/хешами/лицензией.

### P1

Нет — P1 предыдущего аудита (prototype pollution через `data`-слой и `remake-assemble.ts`) закрыт:

- `packages/contracts/src/project.ts:34-64,66-73,122-137,356` — запрет reserved-сегментов в `dataPathSchema`, рекурсивная проверка JSON-значений и `definition` новых элементов;
- `services/builder/src/remake-assemble.ts:103-119,127-147,153-172,214-250` — запрет reserved-сегментов в `parseDataPath`/`setAtPath`/`patchAtPath`/`deleteAtPath`, `Object.hasOwn`, защита `deepMerge`;
- регрессионные тесты `tests/project.test.ts:393-435` и `tests/base-project-assembly.test.ts:123-165` (пути `__proto__.*`, `constructor.prototype.*`, вложенные значения с `__proto__`/`constructor`, отсутствие `polluted` на `Object.prototype`) — зелёные.

### P2

1. **`headless-oracle.ts` не пинит и не ограничивает `index.js` пакета оракула (и пути `core.jsPath`/`core.wasmPath`), а пин-проверка выполняется после импорта `index.js`.**
   - **Где:** `services/extractor/src/oracle/headless-oracle.ts:355-399` (`resolveInstalledOracle` импортирует `indexPath` через `import()` до проверки версии/хешей, берёт `core.jsPath`/`core.wasmPath` из экспорта пакета без проверки, что они внутри `packageRoot`), `:598-615` (пакетный пин проверяется уже после импорта `index.js` и до импорта glue), `scripts/fetch-oracle.mjs:37-54` (`verifyPackageDir` проверяет `package.json` version и hashes wasm/glue, но не `index.js` и не имя пакета).
   - **Суть:** `ORACLE_SPEC` фиксирует integrity tarball'а, версию и SHA-256 `wasm`/glue, но не хеширует `index.js` (точку входа, которая исполняется при `import()` и может указывать произвольные `core.jsPath`/`core.wasmPath`). При первичной установке через `npm run oracle:install` защищает integrity tarball'а, но локально изменённый/подменённый `workspace/oracle/romdev-core-gpgx/index.js` выполнится до любых пин-проверок; также `--status`/`getOracleInstallationStatus()` проверяет только пакетный пин (`:402-430`) и не проверяет core-пин (library name/version/api), хотя `runOracle` делает это после `_retro_init`.
   - **Почему важно:** заявленная модель «фиксация версии/лицензии + проверка пина» должна покрывать все исполняемые артефакты dev-эталона; сейчас гарантия целостности неполная, а сообщение `Pin: ok` в `--status` уже про версию/хеши пакета, но не про ядро.
   - **Фикс:** добавить в `ORACLE_SPEC.package` SHA-256 `index.js` и проверять его в `verifyPackageDir`/`resolveInstalledOracle` до `import()`; проверять, что `core.jsPath`/`core.wasmPath` лежат внутри `packageRoot`; для `--status` явно печатать, что проверен пакетный пин (или запускать лёгкую проверку core-пина); при желании отвергать fallback на `node_modules` вне `workspace/oracle`/`ORACLE_PACKAGE_PATH`, чтобы эталон не подхватывался случайно из дерева зависимостей (`headless-oracle.ts:334-338`).

2. **Не исправлен P2 прошлого аудита: `normalizeRemakeHookSource` ломает многосоставные скрипты хуков.**
   - **Где:** `services/builder/src/remake-mods-bundle.ts:52-65`.
   - **Суть:** эвристика `functionLike` оборачивает в `export default ( ... );` любой исходник, начинающийся с `function`/`async function`; скрипт `function helper() {...}\nfunction myHook(ctx) {...}` превращается в синтаксически невалидный `export default ( function helper... function myHook... );`.
   - **Почему важно:** SDK v0 позиционирует `handler`/`asset` как обычный TS-код проекта; исходники с helper-функцией ломают `build-remake`/Vite без понятной диагностики.
   - **Фикс:** различать одиночное function/arrow-выражение и скрипт из нескольких объявлений (AST/проверка второго statement либо оставлять исходник как есть и добавлять `export default <name>;`/`export default (typeof <name> === "function" ? <name> : undefined);`); добавить тесты на helper+handler, `export` в комментарии/строке, пустой исходник.

3. **Не исправлен P2 прошлого аудита: `collectRemakeBundleAssets` проверяет пути ассетов лексически, без realpath/symlink.**
   - **Где:** `services/builder/src/remake-build.ts:114-133`.
   - **Суть:** проверяются `..`, абсолютность и `isInside(remakeDirAbs, abs)`, но не `fs.realpathSync(abs)`; symlink-ассет внутри `remake/` может вывести чтение за пределы `workspace/extracted/` и попасть data URL в `runtime.js`. В `remake-export.ts`/`remake-assemble.ts` realpath-проверки есть.
   - **Почему важно:** это последний шаг перед публикацией статической сборки, а документация заявляет защиту от symlink-escape.
   - **Фикс:** для каждого ассета проверять `realpathSync(abs)` внутри `realpathSync(remakeDirAbs)` и обычный файл; добавить тест с symlink-ассетом.

4. **Не исправлены остаточные P2 прошлого аудита: лимиты длин `handler`/`patch`, дублирование `stableIdSchema`, `romPath` в `FullReverseManifest`, permission-правило `auditor.md`.**
   - **Где:** `packages/contracts/src/mods.ts:111` (`handler: z.string().min(1)` без `max`), `packages/contracts/src/project.ts:257` (`handler` без `max`), `:331` (`patch` без `max`), `:8-16` (локальная копия `stableIdSchema`), `packages/contracts/src/full-report.ts:86,149` (`romPath` в манифесте/отчёте), `.opencode/agents/auditor.md:8-10` (разрешено редактировать `docs/review-*.md`, а протокол требует `docs/audit-opencode-*.md` — это же заблокировало запись отчёта инструментом write в данной сессии).
   - **Суть:** отсутствие верхних границ у строк кода/патчей в импортируемом `Project` (DoS/размер), риск расхождения копий `stableIdSchema`, локальный путь ROM в игнорируемом `manifest.json`/`report.md`, несоответствие permission-конфига протоколу аудитора.
   - **Почему важно:** целостность контрактов, воспроизводимость процесса и приватность локальных путей; для 9.1 не блокирующе, но стоит закрыть при следующей правке контрактов/агентов.
   - **Фикс:** вынести `stableIdSchema` в общий модуль, добавить разумные `max` для `handler`/`patch`/`definition` и проверять бюджет в `assembleRemakePack`, заменить `romPath` на `game`/хеш ROM, синхронизировать permission в `auditor.md` с `docs/audit-*.md`.

5. **Docker-контекст и CI-проверки не покрывают отсутствие оракула в образе/сборках явно.**
   - **Где:** `Dockerfile:37-39` (`COPY scripts/ ./scripts/`, `COPY tests/ ./tests/`), `tests/boundaries.test.ts:306-348` (проверяются только workspace-манифесты и строка `package-lock.json`, но не корневой `package.json`/`Dockerfile`/`dist/web`/Remake Pack).
   - **Суть:** фактически сейчас всё корректно (Dockerfile не копирует `workspace/` и не запускает `oracle:install`, в `dist/web`/Remake Pack оракул не входит), но автоматической регрессии на появление `romdev-core-gpgx` в корневом `package.json`, `Dockerfile` или в собранных артефактах нет; также нет allowlist-проверки лицензий зависимостей (P0-риск может вернуться под другим именем пакета).
   - **Почему важно:** именно так P0 и появился в прошлый раз — через ручную правку манифеста/lock; защита должна быть автоматической, а не только по имени одного пакета.
   - **Фикс:** расширить `tests/boundaries.test.ts` проверкой корневого `package.json`, `Dockerfile`, отсутствия `romdev-core-gpgx`/`Genesis-Plus-GX`/`oracle` в `dist/web` и Remake Pack, а также проверкой allowlist лицензий `dependencies` (или отдельным скриптом в CI).

## Пробелы тестов

- **Пин/целостность оракула:** `tests/oracle.test.ts` проверяет `validateOraclePin` на unit-уровне и `Pin: ok` для корректной установки, но нет теста на расхождение пина в `runOracle`/`--status` (подменённые `wasm`/glue/`package.json`, отсутствующий `wasm`/glue при наличии пакета), на проверку `index.js` и на выход `--status` с кодом 1 при `MISMATCH`. Нет теста на `scripts/fetch-oracle.mjs` (отказ при integrity/shasum mismatch, защита tar от traversal/symlink, очистка staging, `--force`, `ORACLE_PACKAGE_PATH`/`WORKSPACE_PATH`).
- **CLI `oracle`:** нет тестов на невалидные значения `--capture`/`--snapshot` (пустой список, нецелые, дубликаты), на symlink-escape в `--output` (проверяется только лексический выход), на `--wav` без `--memory`, на `--snapshot` без `--memory`, на `--capture` нескольких кадров, на `--input` с невалидным JSON/схемой, на `ORACLE_PACKAGE_PATH` как каталог пакета.
- **Headless-оракул:** нет теста на `includeFrameDigests: false`, на выбор `pixelFormat` 0/1 (тестируется только конвертация функций, а реальный прогон — RGB565), на ветку одиночного `audio_sample` (сейчас звук приходит через `audio_sample_batch`), на `retro_serialize_size() == 0`/ошибку сериализации, на отсутствие видео-кадра до первого рендера, на `maxFrames`/таймаут и на поведение при повреждённом ROM.
- **Границы Этапа 9.1:** нет автоматической проверки, что оракул/его WASM отсутствуют в `Dockerfile`, корневом `package.json`, `dist/`/`dist/web`/`remake/web` и `remake/pack.json` (сейчас проверяются только workspace-манифесты и `package-lock.json`); нет проверки allowlist лицензий зависимостей.
- **P1-регрессии:** тесты покрывают `set`/`patch` по зарезервированным путям и значениям и `new.definition`, но нет отдельных тестов на `delete` по reserved-пути через `assembleRemakePack`, на явный обход `parseDataPath`/`setAtPath`/`patchAtPath`/`deleteAtPath` (defense-in-depth без zod-валидации) и на `deepMerge` с вложенным `__proto__` в базовом JSON-ассете (не только в значении патча).
- **P2 прошлого аудита:** нет тестов `normalizeRemakeHookSource` на многосоставные скрипты/`export` в комментарии и на symlink-escape в `collectRemakeBundleAssets`; нет CLI-теста `--project <path>` для `remake`/`export-remake-pack`/`build-remake` и тестов лимитов длин `handler`/`patch` (последние станут актуальны после введения `max`).
- **Этап 9 далее:** `HardwareTrace` (9.5), дифференциальный стенд (9.6) и корпусный прогон (9.7) пока не имеют тестов/скаффолдов; в CI без установленного оракула интеграционные тесты 9.1 пропускаются, поэтому исполнение libretro-WASM в CI не проверяется (только синтетические unit-тесты спецификации/ввода/конвертации).
