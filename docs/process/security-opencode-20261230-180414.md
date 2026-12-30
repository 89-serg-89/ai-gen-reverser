# Security-аудит шага 20.2 ROADMAP

- **Дата:** 2026-12-30 18:04 (локальное время)
- **Шаг:** 20.2 «Сверка с Definition of Done и закрытие оставшихся разрывов» (TD-151, сценарий ввода `corpus.input`, TD-152)
- **База сравнения:** `66ddd3a` (шаг 20.1), диапазон `66ddd3a..рабочее дерево` (не закоммичено)
- **Проверяющий:** security (read-only)

## Вердикт

Блокирующих уязвимостей (P0/P1) нет. Изменения шага — сборка `bytesToBase64` кусками (анти-OOM, TD-151), структурированный 3-кнопочный пад в оракульных путях (`retropadMaskToGenesisPadInput`), проброс явного `corpus.input` из `workspace/games-configs/<game>.json` в `quality-passport`/`corpusDigest` и однократный `JSON.parse` артефактов паспорта с передачей объекта в объектные `parse*` контрактов (TD-152) — не добавляют сетевой/веб/exec/vm-поверхности, не ослабляют path-guard/symlink-защиту сбора артефактов, не вносят секретов, ROM-байтов, приватных ключей или абсолютных пользовательских путей в дифф. Найдены два P2 уровня hardening (локальный вектор, доверенный конфиг проекта/`workspace/extracted/`): невалидируемый до digest/`runCorpus` `corpus.input` и остаточное удержание текстовой строки артефакта после однократного `JSON.parse`. Шаг не блокируют. TD-148 (20.3), TD-149, TD-150 и ограничения реального корпуса — известные записи реестра/отчёта, не находки этого аудита.

## Область проверки

- **Дифф:** `git diff 66ddd3a` (рабочее дерево), 28 изменённых файлов + новый `docs/process/universalization-20.2-20261230.md`; `package.json`/`package-lock.json` не менялись.
- **Ключевые файлы, прочитанные целиком/в окружении:**
  - `packages/runtime/src/core/vdp.ts` (`bytesToBase64` — куски по 16 384 символа + один `join`) и потребители (`hle-genesis.ts`, `genesis-sound.ts`, `genesis-sram.ts`, `genesis-audio-hardware.ts`).
  - `packages/contracts/src/types.ts` (`GameCorpusConfig`, `GameConfig.corpus`).
  - `services/extractor/src/core/quality-passport.ts` (`clampCorpusInputToFrames`, `effectiveEntries`, `computeQualityPassportCorpusDigest`, `runQualityPassport`), `quality-passport-artifacts.ts` (`readJsonSafe`, `artifactJsonComplexityIssue`, `checkPathComponents`, `isSafeNonEmptyFile`, `sanitizeError`).
  - `services/extractor/src/oracle/{corpus,differential-bench,differential-equivalence,vdp-golden}.ts` и `oracle-input.ts` (`parseOracleInputScript`, `buildOracleInputMaskTable`); `services/extractor/src/core/m68k-emulator.ts` (`applyControllerInput`, `EmulatorPadInput`), `m68k-hle-runtime.ts` + `packages/runtime/src/core/hle-genesis.ts` (`applyControllerInput`, `HleInputFrame`), `packages/runtime/src/core/genesis-controller.ts` (биты маски, `start = 0x0080`).
  - `services/extractor/src/core/game-identity.ts` (`loadGameConfigEntries`, `resolveGameIdentityForRom`), `src/index.ts` (`runQualityPassportCommand`), `src/cli-commands.ts`, `docs/cli.md`, `docs/tech-debt.md`, `workspace/games-configs/sonic.json`.
  - Контрактные парсеры, принимающие объект: `parseExactCoreArtifact`, `parseRemakePack`, `parseLiftedProgram`, `parseGeneratedRules`, `parseMutabilityMarkupReport`, `parseSemanticCoverage`, `parseLinkedCoreManifest`, `parseEquivalenceReport` и их `validate*`/`*Json`-обёртки; `packages/contracts/src/content-hash.ts` (`canonicalJson`).
  - Тесты: `tests/quality-passport.test.ts`, `tests/corpus.test.ts`, `tests/differential-bench.test.ts`, `tests/m68k-equivalence.test.ts`, `tests/vdp-golden.test.ts`, `tests/helpers/fixture-rom.ts`.
- **Гейты:** таблица `reviewer` в файлах репозитория отсутствует (revьюер возвращает вердикт в сессию); опираюсь на факт `APPROVE` и не перезапускал полный набор. Точечно: `npx vitest run tests/quality-passport.test.ts` — 12/12 passed (включая новые тесты `corpus.input`: digest/кэш/граница `frames`). Зависимости/лок-файл не менялись → `npm audit` не запускался. Границы пакетов не менялись → `npm run check:boundaries` не перезапускался.

## Находки

### P0
Нет.

### P1
Нет.

### P2

1. **`services/extractor/src/core/quality-passport.ts:1230-1240, 1287-1316` + `src/index.ts:1219` (`corpus.input` из `games-configs` попадает в `canonicalJson` и `runCorpus` без предвалидации) — локальный DoS/аварийное завершение прогона паспорта (CWE-20/CWE-400, hardening).**
   `identity.config?.corpus?.input` берётся из `loadGameConfigEntries` (`game-identity.ts:52-55`), где конфиг — сырой `JSON.parse` без zod-валидации и без лимита размера файла. Далее `clampCorpusInputToFrames` проверяет только `typeof object`/`Array.isArray(events)` и фильтрует события с числовым `frame >= frames`; всё остальное (нечисловой/отрицательный `frame`, неизвестные ключи, дубликаты, нестрого возрастающие кадры, невалидный `schemaVersion`, огромный `events[]`, глубокая вложенность) уходит в `computeQualityPassportCorpusDigest` → рекурсивный `canonicalJson` (без ограничения глубины/узлов) и в `runCorpus` → `parseOracleInputScript` (строгий zod, `events: z.array(...)` без `.max()`, бросает на первом невалидном элементе **вне** per-entry `try/catch` в `corpus.ts:1329`). Итог: одна опечатка/невалидная секция `corpus.input` в одном `games-configs/<game>.json` роняет весь прогон `quality-passport` (все ROM) с кодом 1 вместо записи причины по игре; гигантский/глубокий конфиг добавляет рекурсивный обход в digest. Вектор локальный: нужен доступ к записи в `workspace/games-configs/` (доверенный конфиг проекта, не сеть/ROM), поэтому не P1.
   *Предложение:* валидировать `corpus.input` до digest через `parseOracleInputScript` (и/или zod-схему `oracleInputScriptSchema` с `.max()` на число событий/размер JSON) в `src/index.ts` или в `runQualityPassport`, при ошибке фиксировать per-entry `pipelineError`/warning (или отбрасывать секцию) вместо abort всего прогона; ограничить `events.length` (например, ≤ 10 000) и глубину перед `canonicalJson`.

2. **`services/extractor/src/core/quality-passport-artifacts.ts:182-191` (остаточный пик памяти при однократном разборе 64 МиБ артефакта) — hardening, не блокирует.**
   TD-152 закрыт корректно: двойного `JSON.parse` больше нет, объектные `parse*` вызывают те же zod/`validate*` (в т.ч. проверку `contentHash`), предпроверка сложности (`artifactJsonComplexityIssue`) и лимиты (64 МиБ / 25 000 элементов массива / 500 000 узлов / глубина 48) выполняются до тяжёлых валидаторов. Но `readJsonSafe` по-прежнему держит в памяти всю строку `text` (до 64 МиБ ≈ 128 МБ UTF-16 в V8) одновременно с уже построенным деревом `parsed` (строка остаётся в области видимости до выхода из функции и `return { kind: "ok", value: parsed }`). Это не двойной разбор и не новая поверхность; для локального CLI приемлемо, но при желании можно обнулять/освобождать `text` сразу после `JSON.parse` (или читать/парсить через поток) — тогда пик снизится до одного дерева.

## Проверенный чек-лист

- **Пути и ФС:** path-guard сбора артефактов (`collectQualityPassportArtifacts`, `readJsonSafe`, `checkPathComponents`, `isSafeNonEmptyFile`) не ослаблен: `GAME_SLUG_PATTERN`, `lstat` + `realpath` для `extracted`/`extracted/<game>`, по-сегментная проверка компонентов (`symlink`/выход из `extracted/<game>`), `O_NOFOLLOW` на POSIX и повторная сверка `dev/ino`/`realpath` после `open`. Изменение TD-152 затрагивает только возвращаемое значение (`value` вместо `text`) и не меняет проверки/лимиты; `isSafeExactCoreFilePath` для `files.wasm.file`/`files.romImage.file` сохранён. Новых путей из `corpus.input`/`games-configs` в ФС нет (конфиг читается из фиксированного `workspace/games-configs/*.json`). Записи/распаковки/symlink-гонок шаг не добавляет.
- **Инъекции команд:** изменений нет; новые поля конфига в команды/`execFile`/`r2` не попадают (`input` уходит только в цифровые маски эмулятора/оракула). Shell-строк нет.
- **Веб/Studio:** не применимо — `services/studio`, HTML/CSP/HTTP-маршруты не менялись.
- **Исполнение недоверенного кода:** не применимо — нет `eval`/`new Function`/`vm`/WASM-границ; `retropadMaskToGenesisPadInput` — чистая битовая функция (12-битная маска → `{ inputMask, type: "3-button" }`, `start = 0x0080`), без строковой генерации кода. Структурированный ввод поддержан и в `runM68kEmulator` (`applyControllerInput`), и в `runM68kHle`/`GenesisHleSystem` (`HleInputFrame`), типы совпадают; неизвестные кнопки по-прежнему отфильтровываются предупреждением (`select/x/y/l/r`).
- **Валидация и DoS:** `frames` ограничены `1..600` в `quality-passport`/`corpus`; `clampCorpusInputToFrames` отбрасывает события вне окна, не мутируя исходный объект (`{ ...record, events }`); `canonicalJson` для JSON-значений из конфига безопасен (без циклов), но без лимита глубины/размера `corpus.input` — см. P2-1. `bytesToBase64` корректен на границах (chunk кратен 4 символам; хвост добавляется отдельным `join`), собирает плоскую строку без cons-дерева — TD-151 закрыт без нового риска (пик ~2× длины base64 на `join`, но без OOM-дерева). Объектные `parse*` валидируют `unknown` теми же zod-схемами и `contentHash`, что и `*Json`; `parseRemakePack`/`validate*` возвращают результат `safeParse`, мутации входного объекта нет. Прототип-поллюшен/ReDoS/небезопасная десериализация не затронуты (`JSON.parse` без reviver).
- **LLM-границы:** не применимо — LLM-поток шаг не меняет; `corpus.input` — локальный конфиг, не вывод LLM; секреты/ключи в коде/доке/отчёте отсутствуют.
- **Сеть, Docker, зависимости:** новые зависимости/изменения `package-lock.json`/Dockerfile отсутствуют; сетевых вызовов и серверов шаг не добавляет; оракул остаётся dev-only в `services/extractor/src/oracle/` (`retropadMaskToGenesisPadInput` экспортируется из oracle-модуля, но используется только extractor/oracle-путями и тестами; границы пакетов не изменены).
- **Утечки и юридический периметр:** в диффе нет ROM-байтов, `workspace/extracted/`, `workspace/roms/`, golden-байтов, приватных ключей и абсолютных пользовательских путей. `docs/process/universalization-20.2-20261230.md` содержит только относительные пути `workspace/roms/...`, публичные названия ROM и метаданные (SHA-256/размеры/замеры heap) — как в 20.1; проверено grep по изменённым файлам (совпадения `C:\...`/`/home/...` — только существующие синтетические тест-фикстуры редакции путей в `tests/quality-passport.test.ts`, не реальные пути). `sonic.json` содержит только явный сценарий ввода и заметки, без байтов ROM.
- **Тесты:** новые тесты не используют реальные байты ассетов; Sonic-smoke в `tests/corpus.test.ts` имеет `skipIf(!sonicAvailable)` и читает gitignored локальный ROM; добавленные проверки digest/кэша/границы `frames` в `tests/quality-passport.test.ts` зелёные (прогон выше).

## Пробелы тестов безопасности

- Нет негативного теста на невалидный `corpus.input` из `games-configs` (неизвестная кнопка, нечисловой/отрицательный `frame`, дубликаты/нестрого возрастающие кадры, лишний ключ, `schemaVersion !== 1`): сейчас поведение — abort всего прогона паспорта; после фикса P2-1 стоит закрепить per-entry ошибку/warning.
- Нет теста на ограничение размера/глубины `corpus.input` (огромный `events[]` / глубокая вложенность) до `canonicalJson`/zod.
- Нет отдельного теста `bytesToBase64` на размеры по обе стороны границы чанка (например, 16 383/16 384/16 385 байт и несколько чанков) с побайтовым сравнением с эталоном — текущие тесты неявно покрывают через снимки/рендер, но граница `CHUNK_CHARS` не закреплена явно.
- Нет прямого негативного теста объектных `parse*` (`parseLiftedProgram({})`, `parseExactCoreArtifact({} )` и т.п.) — покрыты только `*Json`-обёртки; для TD-152 полезно закрепить, что объектный путь отклоняет мусорные объекты с той же строгостью и не мутирует вход.
