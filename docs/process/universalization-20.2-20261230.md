# Универсализация 20.2: сверка с Definition of Done и закрытие оставшихся разрывов

- **Дата:** 2026-12-30
- **База:** `66ddd3a` (шаг 20.1)
- **Окружение:** Node.js v22.23.4; локальные ROM в gitignored `workspace/roms/` (Dune `b1bbe731…`, Sonic `46160baa…`); dev-оракул установлен в `workspace/oracle/`; `r2`/`OPENAI_API_KEY` отсутствуют (детерминированный маршрут).
- **Цель:** сверить этап 20 с Definition of Done North Star и закрыть разрывы, найденные в 20.1 и относящиеся к шагу (OOM длинных прогонов, ввод Start в эмуляторе/корпусе, двойной разбор крупных артефактов паспорта, сценарий ввода в паспорте).

## Что исправлено в коде

1. **TD-151 — OOM на длинных прогонах корпуса.** Причина — `bytesToBase64` в `packages/runtime/src/core/vdp.ts` строил строку через `+=` по одному символу: V8 держал дерево cons-строк (~12 МиБ на один кадр 320×224 в base64), поэтому 360–600 кадров упирались в heap. Теперь строка собирается кусками по 16 384 символа и склеивается одним `join`; результат — плоская строка. Замер: Sonic 600 кадров без ввода — ~14 с, ~237 МБ heap (при `--max-old-space-size=1024`); 360 кадров с `Start` — ~6,7 с / ~145 МБ. Добавлен `skipIf(!sonicAvailable)`-smoke в `tests/corpus.test.ts`: Sonic, 600 кадров, `Start` на 540-м кадре → валидный отчёт, `gameplay`, без parity warning.
2. **Ввод Start (3-кнопочный TH-протокол) в оракульных путях.** `retropadMaskToGenesisControllerByte` (сырой байт TH=1) не нёс Start/A; добавлен `retropadMaskToGenesisPadInput` (структурированный `EmulatorPadInput`/3-button: up/down/left/right/a/b/start), который использует `GenesisControllerPad` с TH=0 (`start` — бит 5, `a` — бит 4). Переведены `corpus`, `differential-bench`, `vdp-golden`, `differential-equivalence` и тест `m68k-equivalence`; `start` убран из списка неподдерживаемых кнопок (остались `select/x/y/l/r`), warning-текст обновлён. На Sonic это открывает реальный выход с титульного экрана (после boot/logo) и движение после ввода.
3. **Сценарий ввода в паспорте качества.** В `GameConfig` добавлена явная секция `corpus.input` (`GameCorpusConfig`, формат `OracleInputScript`), `runQualityPassport` передаёт её в `runCorpus` и включает в `corpusDigest` (изменение сценария инвалидирует кэш). События за пределами окна `--frames` отбрасываются, чтобы короткий прогон не падал. В `workspace/games-configs/sonic.json` добавлен `corpus.input`: `Start` на 540-м кадре (после boot/logo), отпускание на 545-м. Это единственная явная правка конфига Sonic для корпуса; автогенерация остальных секций не менялась.
4. **TD-152 — один разбор крупного JSON в паспорте.** `quality-passport-artifacts.ts` больше не возвращает сырой текст и не вызывает `parse*Json` повторно: `JSON.parse` + предпроверка сложности выполняются один раз, готовый объект передаётся в объектные `parseExactCoreArtifact`/`parseLinkedCoreManifest`/`parseRemakePack`/`parseLiftedProgram`/`parseGeneratedRules`/`parseMutabilityMarkupReport`/`parseSemanticCoverage`/`parseEquivalenceReport`. Поведение ошибок/санитизации сохранено.

## Локальные прогоны (после исправлений)

| Команда | Результат |
| --- | --- |
| `quality-passport --oracle --frames 600 --tool-fingerprint 20.2-dod-600` | код 0; `A 0, B 1, C 1, D 0`, средний балл 62.5; Sonic **B** (75), Dune **C** (50) |
| Sonic в паспорте (`--frames 600`) | проходит `starts`, `menu` (134), `gameplay` (динамика после `Start` на 540-м; `corpus.no-gameplay` снят); остаются `oracle.{frame,ram,audio}-divergence` и `semantic.coverage-missing` |
| Dune в паспорте | `corpus.no-gameplay` (ввод на 600 кадрах не доводит до геймплея — меню/поток Dune на 2300+ кадрах, конфиг не менялся), расхождения оракула, `semantic.coverage-missing`; C |
| `tests/corpus.test.ts`, `tests/quality-passport.test.ts`, `tests/differential-bench.test.ts` | 57 passed (включая реальный Sonic 600 кадров smoke и синтетику/оракул Dune) |

## Сверка с Definition of Done North Star

| Пункт DoD | Статус на 20.2 | Комментарий |
| --- | --- | --- |
| Dune закрыта полностью (титул → меню → все миссии → финал) в обоих режимах и модифицируема в Studio | **частично** | Точная копия (`fidelity`) — 12.6; ремейк-кампания на синтетике и Studio-правки — 18–19; реальные данные 27 миссий Dune и прогон до финала — **20.3 (TD-148)**; `overrides`/SDK-хуки в режиме кампании не привязаны — **TD-149**. |
| Один конвейер проходит любое количество ROM без ручного конфига; ручные правки — только явные патчи поверх автогенерации | **подтверждено на Dune + Sonic, ограничено корпусом из 2 ROM** | `extract-all → process-all --mode remake → build-remake` проходит на Sonic (20.1); ручные адреса/сценарий ввода Sonic остаются явными секциями `games-configs/sonic.json`; для произвольного ROM без конфига ядро/разметка/lifted/rules/пак генерируются автоматически. |
| Метрики приёмки: кадры ≥ 99.5% на скриптовых сценариях, RAM на чекпойнтах, аудио-отпечатки, 0 вручную вписанных адресов на универсальном маршруте | **не достигнуто на реальном корпусе** | Паспорт честно фиксирует `oracle.frame/ram/audio-divergence` на 240/600 кадрах (синтетика и точное ядро/`equivalence` покрыты отдельно); в конфигах Dune/Sonic есть ручные адреса. Это следующие улучшения точности/автоконфига, а не регресс. |
| Метрика массовости: паспорта A/B/C/D по корпусу; после улучшения инструмента корпус перепрогоняется автоматически | **выполнено** | `quality-passport` v1: A/B/C/D-правила, кластеры/очередь, fingerprint + `corpusDigest` (включая `corpus.input`), перепрогон после улучшения; 20.2 поднял Sonic C→B; синтетические A/B/C/D — в `tests/quality-passport.test.ts`, реальный корпус — Dune/Sonic C/B. |
| Работает без ROM, эмулятора, Node и сети в рантайме | **выполнено** | Runtime/публикуемая `remake-project`-сборка не содержат ROM/точного ядра; правовой контур проверен 15.4/19–20. |
| Модифицируемость (визуал/звук/данные/логика/механики без ROM) | **выполнено для Studio-слоёв, с оговоркой TD-149** | `assets/data/bindings/patches` и правки Studio проверены E2E 19.1–19.2; `overrides`/SDK-хуки в `OpenLogicCampaign` — открытый долг. |

## Оставшиеся разрывы (не входят в 20.2 / следующий шаг)

1. **TD-148 / шаг 20.3:** реальные данные кампании Dune (placements/спавны/доход для 27 миссий) и прогон трёх домов до финала.
2. **TD-149:** привязка `overrides` и SDK-хуков к `OpenLogicCampaign` (сейчас `mods.bindRuntime` только у legacy `GameRuntime`).
3. **TD-150:** оставшиеся негативные E2E Studio API, звук после publish, E2E overrides/хуков в кампании.
4. **Грейд A на реальном корпусе:** нужны валидный `equivalence`/совпадение с оракулом и полный `semantic-coverage` (пересказ/миграция) для Dune/Sonic; сейчас Sonic B, Dune C.
5. **Sonic Remake Pack:** по-прежнему `title` + `native` без `remake.screens/texts/graphics/audio/gameModel` и открытой логики; это контент/конфиг платформера, а не блокер универсального конвейера/паспорта.
6. **Покрытие корпуса:** локально проверены 2 ROM; массовость A/B/C/D подтверждена синтетическим корпусом тестов и правилами паспорта.

## Процесс и безопасность

- **Ревьюер:** CHANGES REQUESTED → APPROVE. Исправлены P1 (`knowledge/m68k-equivalence.md` описывает `retropadMaskToGenesisPadInput`/TH-протокол и `select/x/y/l/r` как непредставимые) и P2 (список экспортов в `knowledge/differential-bench.md`; fingerprint паспорта считается по эффективному входу после обрезки `--frames`; compile-time drift-стража кнопок `GameCorpusConfig` ↔ `ORACLE_RETROPAD_BUTTONS`; тесты cache-hit/границы `frames-1`/`frames`/эффективного digest; parity-warning тесты `vdp-golden`/`m68k-equivalence` переведены на `x`). Нитовое замечание про формулировку «непредставимые кнопки» в `m68k-equivalence.md` исправлено сразу.
- **Security:** P0/P1 нет (`docs/process/security-opencode-20261230-180414.md`; точечно `tests/quality-passport.test.ts` 12/12). P2 исправлены сразу: (1) `corpus.input` валидируется до fingerprint (`normalizeCorpusInput`: объект/массив событий, лимит `QUALITY_PASSPORT_MAX_CORPUS_INPUT_EVENTS = 4096`, zod-схема `parseOracleInputScript`, ошибка с id записи), (2) в `readJsonSafe` текст файла освобождается до обхода дерева сложности (без одновременного удержания строки до 64 МиБ и объекта), (3) добавлены тесты негативов/лимита `corpus.input` и границ чанков `bytesToBase64`/`base64ToBytes`.
- **Гейты после правок:** `npm test` — 1368 passed / 20 skipped (110 файлов passed, 1 skipped), `npm run typecheck`, `npm run build`, `npm run check:boundaries` 14/14, `npm run docs:check` — зелёные.
