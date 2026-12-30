# Дифференциальный стенд (Этап 9.6)

Стенд «наш эмулятор vs эталон» сравнивает `runM68kEmulator` (Extractor) с dev-only
оракулом Genesis Plus GX на одном ROM, числе кадров и скрипте ввода. Результат —
версионируемый отчёт `differential-bench` (`schemaVersion: 1`), эталонные трассы
кэшируются локально в `workspace/traces/` (gitignored, в продукт не входят).

Модуль: `services/extractor/src/oracle/differential-bench.ts`
(экспортируется из `@ai-gen-reverser/extractor/oracle/differential-bench.js` и
`@ai-gen-reverser/extractor`).

## CLI

```bash
# Сравнить 60 кадров Dune, снимки RAM на кадрах 0 и 59, сохранить отчёт
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 \
  --snapshot 0,59 --output extracted/dune/diff-bench.json

# С тем же скриптом ввода RetroPad, PAL-таймингом и без кэша
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 120 \
  --region pal --input workspace/scripts/input.json --no-cache --output extracted/dune/diff-bench.json
```

`diff-bench <rom> [frames] [--input file] [--snapshot a,b] [--region ntsc|pal]
[--no-cache] [--cache-dir path] [--max-steps n] [--output path]`

- `frames` — 1..600 (по умолчанию 60);
- `--input` — JSON-скрипт оракула `{ "schemaVersion": 1, "events": [{ "frame", "buttons" }] }`
  (кнопки RetroPad), файл только внутри `workspace/`;
- `--snapshot` — 0-based кадры для RAM-diff (по умолчанию последний кадр; можно `[]` в API);
- `--no-cache` — не читать и не писать кэш;
- `--cache-dir` — каталог кэша только внутри `workspace/traces/` (по умолчанию `traces/oracle-cache`);
  относительный путь принимается от корня workspace (`traces/...`) или от cwd (`workspace/traces/...`),
  если итоговый путь попадает внутрь `workspace/traces/`; проверяется и при `--no-cache`;
- `--output` — JSON-отчёт только внутри `workspace/extracted/` (path-guard + symlink);
- ROM читается только из `workspace/`. Код возврата 0 даже при расхождениях (это диагностика),
  1 — при ошибке запуска/валидации/недоступном оракуле.

Сводка печатает: первый расходящийся кадр (размеры и SHA-256 обеих сторон), статус
эмулятора, RAM-diff по снимкам (число отличий/диапазонов/первое смещение), размеры и
хеши PCM, первый расходящийся звуковой кадр, метрики PCM-diff/выравнивания, состояние
кэша и предупреждения.

## Отчёт `DifferentialBenchReport`

`validateDifferentialReport` / `parseDifferentialReport` / `parseDifferentialReportJson`
(ошибки — `DifferentialReportValidationError`):

- `schemaVersion: 1`, `format: "differential-bench"`, `source` (`ai-gen-reverser`/`emulator`);
- `oracle` — наблюдаемая версия/хеши/API оракула; `rom { size, sha256 }`;
- `config { frames, region, cyclesPerFrame, snapshotFrames, audioSampleRate, inputEvents }`;
- `emulator { stopReason, halted, frames, steps, cycles, capturedFrames }`;
- `frames { requested, compared, matched, firstDivergence, entries[] }`: для каждого кадра
  `{ frame, match, oracle: { width, height, sha256 } | null, emulator: ... | null }`.
  SHA-256 считается по RGBA8-кадру (`vdpFrames` эмулятора / `frames.digests` оракула);
  первый несовпадающий кадр (включая отсутствие/разные размеры) — `firstDivergence`;
- `ram { snapshots[], firstDivergentFrame, totalDifferingBytes }`: для каждого запрошенного
  кадра `{ frame, status: "compared"|"missing-emulator", oracle: { size, sha256 }, emulator:
  { size, sha256 } | null, sizeMatch, differingBytes, firstDifference, ranges[{offset,length}],
  rangesTruncated }`. Байты сравниваются напрямую (work RAM в порядке libretro-ядра совпадает
  с RAM эмулятора; проверено на Dune). `maxRamDiffRanges` (по умолчанию 256) ограничивает
  число диапазонов, `differingBytes` считает все отличия; при отсутствии снимка эмулятора
  (ранняя остановка) — `status: "missing-emulator"`, `emulator: null`, `differingBytes: 0`;
- `audio`: `oracle`/`emulator` (`sampleRate`, `channels: 2`, `frames`, `bytes`, `sha256`),
  `equal`, `firstDivergingFrame`, `frames[]` (покадровые PCM-чанки:
  `{ frame, match, oracle/emulator: { pcmFrames, pcmBytes, pcmSha256 | null } | null }`),
  `pcm`: `comparedFrames`, `differingSampleFrames`, `firstDifferingSample`, `maxAbsDelta`,
  `meanAbsDelta`, `rmsOracle/rmsEmulator/rmsDelta`, `peakOracle/peakEmulator`,
  `alignment { maxLagSamples, bestLagSamples, correlation, windowStartSample, windowFrames,
  alignedComparedFrames, alignedDifferingSampleFrames, alignedMeanAbsDelta, alignedMaxAbsDelta }`.
  PCM — stereo Int16LE 44100 Гц; `diffAudioPcm` дополнительно ищет лучший лаг в
  `[-maxLagSamples, +maxLagSamples]` (по умолчанию ±2048 стерео-сэмплов) по окну до
  `alignmentWindowFrames` (4096) стерео-сэмплов от первого ненулевого участка
  (грубый шаг + уточнение), `bestLagSamples > 0` означает задержку оракула относительно
  эмулятора; `aligned*` считаются на пересечении потоков при этом лаге;
- `cache { enabled, hit, written, key, file? }`; `warnings[]` (валидация кэша, ввод, warnings
  эмулятора об приближённых тактах/звуке).
- Схема отчёта (`superRefine`) проверяет не только длины, но и кросс-полевые инварианты:
  `frames.requested === config.frames`, последовательность `frame` в `frames.entries` и
  `audio.frames`, `compared`/`matched`/`firstDivergence` по `entries`, соответствие
  `ram.snapshots` и `config.snapshotFrames`, `ram.firstDivergentFrame`/`totalDifferingBytes`,
  `audio.firstDivergingFrame`/`equal` и совместимость `cache.hit`/`written`/`enabled`/`file`.

## Кэш эталонных трасс

- По умолчанию `workspace/traces/oracle-cache/<key>.json` (`.gitignore` уже игнорирует
  `workspace/traces/`). `cacheDir`/`--cache-dir` допускаются только внутри `workspace/traces/`
  (лексическая и realpath-проверка symlink/junction): каталог проверяется `resolveOracleCacheDir`
  (в т.ч. при `useCache:false`, чтобы ошибка конфигурации не скрывалась), сам файл кэша —
  `resolveOracleCacheFile` (symlink файла наружу отклоняется до чтения/записи).
- `key = SHA-256(canonicalJson({ schemaVersion, format, oracle: пин ORACLE_SPEC, request }))`,
  где `request = { romSha256, frames, input, snapshotFrames }`; `input` нормализуется
  (кнопки в порядке RetroPad, события проверяются `parseOracleInputScript`). Изменение ROM,
  кадров, ввода, снимков или пина оракула даёт новый ключ.
- Формат файла `oracle-trace-cache` (`schemaVersion: 1`, zod `.strict()`): `cacheKey`,
  `request`, `result` (`oracle`-информация, `rom`, `frames.digests`, RAM-снимки с base64,
  PCM `audio.pcmBase64` + SHA-256, `soundFrames` — покадровые `pcmFrames/pcmBytes/pcmSha256`).
  Валидируются длины массивов/кадров, base64↔size↔SHA-256 RAM и PCM, строгая сортировка
  кадров, соответствие `request`/`result`, пересчёт `cacheKey` и совпадение `result.oracle`
  с зафиксированным пином `ORACLE_SPEC` (`id`/`engine`/версии/core/API/wasm/glue); при ошибке —
  `OracleTraceCacheValidationError` / `validateOracleTraceCache`.
- Запись атомарная (tmp + rename); битый/несовпадающий файл не роняет стенд: выдаётся
  warning, оракул перезапускается и кэш перезаписывается. `--no-cache` отключает и чтение,
  и запись.
- В `runOracle` для трассы запрашиваются `includeFrameDigests`, `includeMemoryData`,
  `includeAudioWav`, `captureHardwareTrace` (без RAM/VRAM-данных в трассе) — покадровые
  звуковые хеши и PCM извлекаются в компактную кэшируемую форму (`oracleResultToTraceData`,
  проверка WAV-заголовка/PCM SHA-256).

## API и внедрение зависимостей

- `runDifferentialBench(options, deps?)` — `options { rom, frames, input?, snapshotFrames?,
  region?, cyclesPerFrame?, maxSteps?, useCache?, cacheDir?, maxRamDiffRanges?,
  maxAudioLagSamples?, alignmentWindowFrames? }`. По умолчанию `region: "ntsc"`,
  `cyclesPerFrame: 128006` (NTSC по умолчанию, PAL 152923), `useCache: true`, `audioSampleRate: 44100`, эмулятор запускается
  в `exceptionMode: "vector"` с `maxFrames`, `captureVdpFrames[0..frames-1]`, `snapshots`
  `{ atFrame: frame + 1, label: "frame_<f>" }`, `captureAudio: true`,
  `hardwareTrace: { includeRamData: false, includeVdpDeltaData: false, ramSnapshots: [] }`;
  `maxSteps` по умолчанию `min(50_000_000, max(1_000_000, frames * 200_000))` и ограничен
  сверху `MAX_DIFFERENTIAL_STEPS = 50_000_000` (как `--max-steps` в CLI). `source.version` —
  константа `DIFFERENTIAL_BENCH_SOURCE_VERSION`.
- `deps` (для тестов/внедрения): `fetchOracleTrace(request, rom)` — вернуть `OracleTraceData`
  (кэш и валидация применяются к ней), `runEmulator(rom, options)`, `workspaceRoot` — корень
  workspace для кэша (по умолчанию `getWorkspaceRoot()`).
- Чистые функции: `compareFrameDigests`, `diffRamBytes`, `diffAudioPcm`,
  `buildOracleTraceCacheKey`, `resolveOracleCacheDir`, `loadOracleTraceCache`,
  `saveOracleTraceCache`, `oracleResultToTraceData`, `normalizeDifferentialSnapshotFrames`,
  `retropadMaskToGenesisControllerByte`, `retropadMaskToGenesisPadInput`,
  `collectUnsupportedInputButtons`.
- Константы: `DIFFERENTIAL_BENCH_SCHEMA_VERSION = 1`, `DIFFERENTIAL_BENCH_FORMAT =
  "differential-bench"`, `ORACLE_TRACE_CACHE_SCHEMA_VERSION = 1`, `ORACLE_TRACE_CACHE_FORMAT =
  "oracle-trace-cache"`, `DEFAULT_DIFFERENTIAL_FRAMES = 60`, лимиты/дефолты выравнивания.

## Выравнивание и ввод

- **Кадры видео:** `vdpFrames` эмулятора снимаются при входе VDP-кадра в активную область;
  кадр оракула — после `retro_run` этого кадра. На локальном Dune первые кадры расходятся
  из-за стартового разрешения (оракул 256×192 vs эмулятор 320×224), последующие кадры
  могут совпадать побайтно. Стенд сравнивает индексы кадров как есть (без сдвига).
- **RAM:** снимок оракула на кадре `f` снимается после `retro_run` кадра `f` (состояние после
  `f+1` кадров), поэтому эмулятору заказывается снимок на `atFrame = f + 1`.
- **Звук:** покадровые PCM-хеши оракула берутся из `hardwareTrace.soundDeltas[frame]`; у
  эмулятора baseline-запись frame 0 (без PCM) пропускается, а последующие записи
  `soundDeltas` нумеруются как логические кадры 0, 1, ...; нулевой промежуточный чанк
  (`pcmFrames === 0`) сохраняет позицию как `null` и не сдвигает последующие кадры. Общие
  данные PCM сравниваются как непрерывные потоки.
- **Ввод:** скрипт RetroPad маппится в структурированный 3-кнопочный геймпад Genesis
  (`retropadMaskToGenesisPadInput`: `up/down/left/right/a/b/start`), который эмулятор опрашивает
  по TH-протоколу (`start` и `a` читаются на TH=0, как в оригинальном контраллере).
  `select/x/y/l/r` не входят в 3-кнопочный пад, стенд выдаёт warning и игнорирует их в
  эмуляторе (оракул получает полный RetroPad-скрипт). 6-кнопочный режим (X/Y/Z/Mode) в
  RetroPad-скрипте не представлен; это ограничение parity ввода, а не формата отчёта.

## Тесты и границы

`tests/differential-bench.test.ts` (20 тестов):

- чистые сравнения кадров (первый расход, размеры, отсутствующие), RAM-диапазоны/усечение/
  разная длина, `diffAudioPcm` (совпадение, задержка ±3 и correlation≈1, отличие сэмпла,
  разная длина, нулевой/тихий поток, `maxLagSamples:0`, усечённое окно, валидация опций),
  `oracleResultToTraceData` (успешная конвертация `OracleRunResult` и негативы WAV/аудио/
  снимков/ROM/кадров), маппинг ввода/неподдерживаемые кнопки, нормализация снимков, ключ
  кэша/нормализация кнопок, валидация/round-trip/негативы кэша (включая пин `result.oracle`),
  сохранение/загрузка/битый JSON/неверный ключ, `resolveOracleCacheDir` (только
  `workspace/traces/`);
- `runDifferentialBench` с внедрёнными зависимостями: полный отчёт, валидация схемы и
  кросс-полевых инвариантов/негативы, кэш miss→hit→битый файл→повтор, `useCache:false` без
  записи, symlink файла кэша наружу, нулевой промежуточный PCM-чанк, отсутствие
  RAM-снимка/аудио/`hardwareTrace` эмулятора (`missing-emulator`), передача `inputFrames`/
  `captureVdpFrames`/снимков, предупреждения о неподдерживаемых кнопках, ошибки опций
  (включая `maxSteps > 50_000_000` и `cacheDir` при `useCache:false`);
- `skipIf(!duneAvailable)`: реальный Dune (6 кадров, снимки 0/2/5) — отчёт валиден, первый
  расходящийся кадр 0 (256×192 vs 320×224), 5 совпавших кадров, RAM/аудио сравниваются;
  второй запуск попадает в кэш и даёт те же frames/ram/audio/emulator, запуск с
  `useCache:false` детерминированно совпадает и кэш не использует;
- `skipIf(!oracleAvailable)`: CLI `diff-bench` на синтетическом ROM (2 кадра, `--no-cache`,
  отчёт в `extracted/`) и с `--cache-dir traces/custom` (miss written → hit, файл кэша в
  `workspace/traces/custom`);
- CLI-валидация без оракула: отсутствие ROM (Usage), неверные frames/option/snapshot/
  region/`--max-steps`/`--cache-dir`/`--output` (расширение и вне `extracted/`)/`--input`
  (битый JSON)/snapshot вне диапазона.

Границы: стенд — dev/diagnostic-инструмент Extractor (`services/extractor/src/oracle/`),
оракул-пакет в зависимости/лок/продукт не входит; `tests/boundaries.test.ts` проверяет
наличие модуля и отсутствие импортов оракула вне Extractor. Кэш и отчёты не коммитятся
(`workspace/traces/` и `workspace/extracted/` в `.gitignore`).

## Ограничения 9.6

- Стенд не выносит вердикт «совпало/не совпало» и не прерывается на расхождении — он
  измеряет и показывает первый расходящийся кадр, RAM-diff и звуковой diff; пороги для
  корпусного прогона (Этап 9.7) задаются отдельно.
- RAM сравнивается только на запрошенных кадрах-снимках (64 КБ work RAM; VRAM/CRAM/VSRAM
  и состояние периферии отдельно не диффятся — для VRAM есть `HardwareTrace` 9.5).
- PCM-модель эмулятора приближённая (sample-based YM2612/SN76489, приближённые такты
  CPU/Z80 и задержка аудиовыхода оракула), поэтому побитовое совпадение не ожидается;
  `diffAudioPcm` даёт метрики и выравнивание по лучшему лагу, но не гарантирует
  музыкальную эквивалентность. На локальном Dune (120 кадров) PCM эмулятора пока тише
  оракула (RMS 0 против ~41 при задержке/модели) — это диагностируемый разрыв, а не
  ошибка стенда.
- Выравнивание PCM ищет лаг в ограниченном окне ±`maxLagSamples` (по умолчанию 2048
  стерео-сэмплов) по окну до 4096 стерео-сэмплов; при смене темпа/пропусках за пределами
  окна correlation может быть низкой.
- Ввод эмулятора ограничен 3-кнопочным TH-протоколом (A/Start на TH=0, без 6-кнопочного
  режима), поэтому `select/x/y/l/r` не влияют на его прогон; `start` теперь доходит до игр.
- Кэш — доверенный локальный dev-артефакт в `workspace/traces/` (не продукт, не
  Remake/Base Pack); при отсутствии оракула интеграционные тесты скипаются, чистые
  тесты и тесты с внедрёнными зависимостями работают всегда.
