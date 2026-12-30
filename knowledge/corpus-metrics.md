# Метрики авторазбора по корпусу (`corpus-metrics`, Этап 10.6)

`services/extractor/src/core/corpus-metrics.ts` собирает детерминированный отчёт `corpus-metrics` v1
по набору ROM **без `games-configs`, LLM и оракула**: для каждой записи запускает существующие
авторазборщики через `analyzeRomAutoConfigDetailed` (`code-map`, `data-map`, `sound-map`,
`extract-vdp-assets` — без повторного прогона), считает покрытие кода, долю разобранных данных и
агрегирует частые пробелы по корпусу.

## CLI

```bash
node dist/index.js corpus-metrics [--frames n] [--region ntsc|pal] \
  [--no-synthetic] [--include-local] [--rom <path>] [--manifest <file>] \
  [--no-fuzz] [--iterations n] [--fuzz-frames n] [--seed n] [--fuzz-max-steps n] \
  [--sound-trace] [--sound-frames n] [--max-songs n] [--max-patch-tables n] \
  [--output <path>]
```

- Корпус собирается так же, как у `corpus`: по умолчанию встроенная синтетика (4 ROM),
  `--include-local` рекурсивно ищет `*.gen|bin|md|smd` в `workspace/roms/`, `--rom <path>`
  добавляет ROM (можно повторять), `--manifest <file>` принимает `CorpusManifest` v1
  (`workspace/`, формат `knowledge/corpus.md`), `--no-synthetic` отключает синтетику.
  Per-entry поля manifest (`frames`, `region`, `input`, `maxSteps`, `compareOracle`) в метриках
  не используются: действуют только опции команды (`--frames`, `--region`, ...).
- ROM/manifest читаются только из `workspace/` (path-guard + symlink/realpath); `--output` —
  только внутри `workspace/extracted/`, расширение `.json`, по умолчанию
  `workspace/extracted/corpus/metrics.json`.
- `--frames` — кадры VDP-трассы (1..600, по умолчанию `30`), `--region` применяется ко всем
  анализаторам (`fuzz.region`, `sound-map`, `vdp-assets`).
- Fuzz `code-map`/`data-map` включён по умолчанию: `2` итерации × `4` кадра,
  `--seed` (`0..0xffffffff`, по умолчанию `0x5eed1234`), `--fuzz-max-steps`
  (`1..5000000`, по умолчанию `250000`). `--no-fuzz` отключает fuzz и несовместим с
  `--iterations/--fuzz-frames/--seed/--fuzz-max-steps` (покрытие кода будет нулевым).
- `--sound-trace` включает трассу Z80/PCM и поиск GEMS-песен/таблиц (`sound-map`); по умолчанию
  звук статический. `--sound-frames` (1..600, по умолчанию `120`), `--max-songs` (1..256, по умолчанию и максимум `256`),
  `--max-patch-tables` (1..256, `64`) требуют `--sound-trace`.
- Код возврата 0 при любом распределении `analyzed`/`failed` (read-error/analysis-error — данные
  диагностики), 1 — ошибка опций/путей/записи.

Сводка печатает число ROM (analyzed/failed по видам), покрытие кода, долю данных, звук/графику,
статусы секций `autoconfig` и топ пробелов.

## API

```ts
import {
  runCorpusMetrics,
  validateCorpusMetricsReport,
  parseCorpusMetricsReport,
  parseCorpusMetricsReportJson,
  stringifyCorpusMetricsReport,
  computeCorpusMetricsHash,
  CorpusMetricsError,
  CorpusMetricsValidationError,
  CORPUS_METRICS_FORMAT,
  CORPUS_METRICS_SCHEMA_VERSION,
  CORPUS_METRICS_FIXED_GAP_CODES,
} from "@ai-gen-reverser/extractor/core/corpus-metrics.js";

const report = await runCorpusMetrics({
  entries: [{ id: "dune", kind: "local", rom: romBytes }],
  frames: 30,
  region: "ntsc",
  fuzz: { iterations: 2, frames: 4 },
  soundTrace: false,
  soundFrames: 120,
  maxSongs: 256,
  maxPatchTables: 64,
});
```

`runCorpusMetrics(options, deps?)` асинхронный; `deps.analyzeRom` подменяет
`analyzeRomAutoConfigDetailed` в тестах. `CorpusMetricsEntry { id, title?, kind:
"synthetic"|"homebrew"|"local", romPath?, loadError?, rom? }`; `loadError`/отсутствие/пустой ROM
дают `read-error`, исключение анализатора — `analysis-error` (корпус не падает).

## Отчёт `corpus-metrics` v1 (`zod .strict()`)

- `schemaVersion: 1`, `format: "corpus-metrics"`, `source { engine: "ai-gen-reverser", version }`,
  `rom`-независимый `config` (нормализованные `frames`, `region`, `fuzz { enabled, iterations,
  frames, seed, maxStepsPerRun }`, `soundTrace`, `soundFrames`, `maxSongs`, `maxPatchTables`).
- `entries[]`: `{ id, title?, kind, rom { size, sha256, path? }, status: "analyzed"|"read-error"|
  "analysis-error", failure: { category: "read-error"|"analysis-error", detail } | null,
  metrics: RomMetrics | null, gaps: Gap[], warnings[] }`. Для `read-error` — rom `size: 0`,
  `sha256: "0"*64`; для `analysis-error` — реальные size/sha ROM.
- `RomMetrics { romBytes, code, data, sound, graphics, autoconfig }`:
  - `code`: `functionCount`, `instructionCount`, `codeBytes` (объединение диапазонов
    `functions[].address..endAddress` в байтах ROM), `directCallCount`, `indirectCallCount`,
    `resolvedIndirectCallCount`, `unresolvedTargetCount`, `unresolvedIndirectCallCount`,
    `jumpTableCount`, `dataReferenceCount`, `fuzzEnabled`, `fuzzExecutedRomInstructions`,
    `fuzzCoveredStaticInstructions`, `instructionCoverageRatio`,
    `functionsReachedByFuzz`, `functionCoverageRatio`.
  - `data`: счётчики таблиц по ролям (`tableCount`, `dataTableCount`, `recordTableCount`,
    `pointerTableCount`, `lookupTableCount`), `textCount`, `ruleCount`; байты `tableBytes`,
    `textBytes` (объединения `[address, address+byteLength)`), `parsedDataBytes`
    (объединение таблиц/текстов вне кода), `nonCodeBytes = romBytes - codeBytes`,
    `dataShareRatio = parsedDataBytes / nonCodeBytes`, `accountedByteRatio =
    (codeBytes + parsedDataBytes) / romBytes`, `unclassifiedBytes = romBytes - codeBytes -
    parsedDataBytes`; `lowConfidence*Count`, `skippedTableCount` (из
    `autoconfig.sources.dataMap.skippedTables`), `runtimeRomReads`,
    `runtimeRomReadAddresses`, `fuzzTruncatedRuns`.
  - `sound`: `driver`, `driverConfidence`, `driverKnown`, `songCount`, `musicSongCount`,
    `sfxSongCount`, `patchTableCount`, `fmTableCount`, `psgTableCount`, `dacTableCount`,
    `lowConfidenceSongCount`, `lowConfidencePatchTableCount`,
    `lowConfidenceCandidateCount`, `traceEnabled`, `audioActive`.
  - `graphics`: `analyzedFrames`, `displayEnabledFrames`, `scenes`, `staticScenes`,
    `dynamicScenes`, `scrollingScenes`, `palettes`, `tiles`, `spriteFrames`, `animations`,
    `levels`.
  - `autoconfig`: `confidence`, `evidenceCount`, `derivedSections`, `partialSections`,
    `notDerivedSections`, `sections[] { name, status, confidence }`.
- `summary`: `total`, `byKind`, `analyzed`, `failed`, `analyzedByKind`; агрегаты `code`/`data`/
  `sound`/`graphics`/`autoconfig` (суммы по `analyzed`; доли пересчитываются из сумм:
  `instructionCoverageRatio = Σ fuzzCoveredStaticInstructions / Σ instructionCount`,
  `functionCoverageRatio`, `dataShareRatio = Σ parsedDataBytes / Σ nonCodeBytes`,
  `accountedByteRatio = Σ(codeBytes + parsedDataBytes) / Σ romBytes`); `gaps { totalCount,
  uniqueGapCount, entriesWithGaps }`.
- `gaps[]` — агрегат пробелов: `{ code, category, count, entryCount, entries[] }`, сортировка
  `entryCount desc → count desc → code asc`, `entries` — id затронутых записей (по алфавиту).
- `warnings[]` — ошибки анализа на уровне корпуса (`analysis error for <id>: ...`).

### Пробелы (`gaps`)

Каждый пробел — `{ code, category, count }`; `count` — число единиц (элементов/байтов/секций) в ROM,
`count > 0`. В записи `gaps[]` отсортированы по `code`; в агрегате суммируются `count` и
объединяются id записей.

| Код | Категория | Когда и что в `count` |
| --- | --- | --- |
| `code.unresolved-target` | `code` | `code-map.unresolvedTargets.length` |
| `code.unresolved-indirect-call` | `code` | косвенные вызовы без `resolvedTargets` |
| `code.function-not-reached-by-fuzz` | `code` | функции, не достигнутые fuzz (только при включённом fuzz) |
| `code.no-fuzz-execution` | `code` | fuzz включён, но `fuzzExecutedRomInstructions === 0` (1) |
| `data.unclassified-bytes` | `data` | байты ROM вне кода и таблиц/текстов `data-map` |
| `data.low-confidence-table` / `-text` / `-rule` | `data` | кандидаты `data-map` с `confidence: "low"` |
| `data.fuzz-truncated-run` | `data` | `dataMap.summary.fuzzTruncatedRuns` |
| `data.skipped-table` | `data` | `autoconfig.sources.dataMap.skippedTables` |
| `sound.driver-unknown` | `sound` | драйвер `unknown` (1) |
| `sound.no-song-candidates` | `sound` | `songs.length === 0` (1) |
| `sound.no-patch-table-candidates` | `sound` | `patchTables.length === 0` (1) |
| `sound.low-confidence-candidate` | `sound` | песни + таблицы патчей с `confidence: "low"` |
| `graphics.no-display` | `graphics` | `displayEnabledFrames === 0` (1) |
| `graphics.no-scenes` / `no-sprites` / `no-levels` | `graphics` | 0 сцен / спрайт-кадров / уровней (1) |
| `autoconfig.section-partial.<name>` | `autoconfig` | секция `autoconfig` со статусом `partial` (1) |
| `autoconfig.section-not-derived.<name>` | `autoconfig` | секция со статусом `not-derived` (1) |

Имена секций `autoconfig` (`identity`, `sound`, `logic`, `data`, `graphics`, `compression`,
`gameplay`) попадают в код в нормализованном виде (`[a-z0-9.-]`). `CORPUS_METRICS_FIXED_GAP_CODES`
содержит фиксированный список (без `autoconfig.section-*`).

### Валидация

`validateCorpusMetricsReport` проверяет схему `.strict()` и инварианты (`superRefine`-подобно в
коде): уникальные и безопасные `id`; `analyzed` ↔ `metrics !== null`/`failure === null`,
`read-error`/`analysis-error` ↔ `metrics === null`/соответствующий `failure`/нулевые `gaps`;
`read-error` — нулевые size/sha; `gaps[]` отсортированы и без дублей кодов, код соответствует
категории; `summary` точно пересчитывается из `entries` (счётчики, суммы, доли с округлением до
6 знаков); агрегат `gaps` точно пересчитывается и отсортирован; `config.fuzz` согласован
(`enabled: false` → `iterations/frames = 0`); размеры/доли/`tableBytes`/`unclassifiedBytes`
согласованы с `romBytes`. `parseCorpusMetricsReportJson` бросает `CorpusMetricsValidationError`.

## Тесты и границы

- `tests/corpus-metrics.test.ts` (8 тестов): точные формулы байтового покрытия/долей/пробелов на
  подменённом detailed-анализаторе (код `0x200..0x340`, таблицы/текст, GEMS/песни/таблицы,
  low-confidence, секции `autoconfig`), агрегация двух ROM с `--no-fuzz`, сортировка частых
  пробелов, `read-error`/`analysis-error`/пустой ROM, валидация опций и мутаций отчёта, реальный
  синтетический ROM (code/data/sound/vdp + fuzz-покрытие), CLI (синтетика, manifest с synthetic/
  homebrew/отсутствующим ROM, `--include-local`, конфликты опций, path-guard), `skipIf` — Dune
  (валидный отчёт, драйвер GEMS, песни/таблицы патчей, незакрытые секции).
- Модуль живёт в `services/extractor/src/core/`, экспортируется из
  `@ai-gen-reverser/extractor` и `core/corpus-metrics.js`; `tests/boundaries.test.ts` — общие
  границы (Extractor, без утечек в Runtime/SDK/Studio/Builder); отчёт/ROM — только локальные
  dev-данные в `workspace/extracted/` (не коммитятся).

## Ограничения

- `codeBytes` — объединение диапазонов функций `code-map[].address..endAddress`: эвристические
  границы могут включать выравнивание/данные между инструкциями; это оценка, а не доказанное
  разделение код/данные.
- `parsedDataBytes` учитывает только таблицы и тексты `data-map` (не правила, звуковые структуры,
  спрайты/уровни/сжатые блобы): `unclassifiedBytes` включает заголовок/векторы, звук и графику,
  поэтому `dataShareRatio` — доля именно кандидатов `data-map`, а не всех производных данных.
- Fuzz-покрытие зависит от входов/лимитов (3-кнопочный контроллер, seed, шаги); без fuzz доли
  равны 0, а `code.function-not-reached-by-fuzz`/`code.no-fuzz-execution` не считаются пробелами.
- Секции `autoconfig` (`compression`, `gameplay` и др.) всегда дают повторяющиеся пробелы на всех
  ROM — это ожидаемые пробелы текущего авторазбора, а не ошибка конкретной игры.
- `sound-map` без `--sound-trace` опирается на статические ссылки (низкая уверенность/меньше
  кандидатов); метрики отражают выбранный режим (`config.soundTrace`).
- Синтетика проверяет арифметику/агрегацию, но не заменяет реальные ROM; при больших корпусах
  время растёт линейно по числу ROM (fuzz/VDP/звуковая трасса на каждый ROM), результат
  детерминирован при одинаковых опциях.
