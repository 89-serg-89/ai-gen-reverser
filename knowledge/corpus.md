# Корпусный прогон ROM (Этап 9.7)

Корпус отвечает на вопросы: сколько ROM запускается, доходит до меню и до
геймплея, где и почему остановилось. Прогон детерминированный, работает без сети,
ROM и ассеты не покидают локальный workspace.

Модуль: `services/extractor/src/oracle/corpus.ts`
(экспортируется из `@ai-gen-reverser/extractor/oracle/corpus.js` и
`@ai-gen-reverser/extractor`).

## CLI

```bash
# Встроенная синтетика (boot-only / menu-only / menu-gameplay / fatal-stop)
node dist/index.js corpus --frames 24 --output extracted/corpus/synthetic.json

# Локальные ROM из workspace/roms + оракул, трассы и эталонные кадры
node dist/index.js corpus --no-synthetic --include-local --frames 60 \
  --oracle --artifacts extracted/corpus/local --trace --oracle-frames \
  --output extracted/corpus/local-report.json

# Явный ROM или manifest корпуса
node dist/index.js corpus --no-synthetic --rom "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  --frames 30 --oracle --output extracted/corpus/dune.json
node dist/index.js corpus --no-synthetic --manifest workspace/corpus.json --output extracted/corpus/manifest.json
```

`corpus [--frames n] [--region ntsc|pal] [--no-synthetic] [--include-local]
[--rom path] [--manifest file] [--oracle] [--no-cache] [--cache-dir path]
[--output path] [--artifacts dir] [--trace] [--oracle-frames]
[--browser] [--audio] [--max-startup-ms ms] [--max-frame-ms ms]`

- `--frames` — 1..600 (по умолчанию 30); для синтетики создаёт ввод на кадре
  `floor(frames/3)`, для файловых записей это значение по умолчанию.
- `--synthetic` (по умолчанию включён) — четыре встроенных 68k-программы:
  `boot-only` (CPU крутится, display выключен → `starts`/`no-display`),
  `menu-only` (статический VDP-экран → `menu`/`no-gameplay`),
  `menu-gameplay` (статический экран, по `b` на кадре `floor(frames/3)` —
  смена цвета 0 каждый кадр → `gameplay`; кнопка `B` видна HLE-паду при TH=1),
  `fatal-stop` (`STOP #$2700` → `failed`/`fatal-stop`).
- `--include-local` — рекурсивно находит `*.gen|bin|md|smd` в `workspace/roms/`
  (без скрытых каталогов), id `local-<путь>`, `kind: "local"`.
- `--rom` — добавить ROM из workspace (id `rom-<basename>`), можно повторять.
- `--manifest` — JSON `{ "schemaVersion": 1, "entries": [...] }` внутри
  workspace (`romPath` относительно workspace, без `..`/абсолютных путей;
  для `synthetic` обязателен `synthetic`, `romPath` запрещён).
- `--oracle` — для каждой записи дополнительно запускается
  `runDifferentialBench` (с кэшем в `workspace/traces/oracle-cache/`,
  `--no-cache`/`--cache-dir` прокидываются). Оракул — dev-only; CLI проверяет
  установку заранее и падает с кодом 1, если пакета нет.
- `--artifacts dir` — каталог только внутри `workspace/extracted/`; для каждой
  записи пишутся `emulator-frame-<frame>.png` в кадрах-вехах (starts/menu/
  gameplay/last), при `--trace` — `emulator-trace.json` (`HardwareTrace`), при
  `--oracle` — `differential-bench.json`.
- `--oracle-frames` (требует `--oracle` и `--artifacts`) — отдельный прогон
  оракула для эталонных PNG `oracle-frame-<frame>.png` в тех же вехах и, при
  `--trace`, `oracle-trace.json`.
- `--output path` — JSON-отчёт только внутри `workspace/extracted/` (`.json`).
- `--browser` (12.5) — прогон через браузерный рантайм точной копии (headless):
  `compileLinkedCore` + `runNativeHeadless` вместо эмулятора, отчёт `browser-corpus` v1
  с той же классификацией и бюджетами старта/кадра (`--max-startup-ms`/`--max-frame-ms`,
  по умолчанию 2000 мс и 1000/60 мс), `--audio` добавляет PCM-дайджест. Несовместим с
  `--oracle`/`--no-cache`/`--cache-dir`/`--artifacts`/`--trace`/`--oracle-frames`;
  `--audio`/`--max-*-ms` требуют `--browser`. Формат и ограничения —
  `knowledge/runtime-performance.md`.
- Код возврата 0 при любом распределении стадий (это диагностика), 1 — ошибка
  опций/путей/чтения/записи или недоступный оракул при `--oracle`.

Сводка печатает количество ROM по видам, сколько `starts/menu/gameplay/failed`,
сводку оракула (если включён) и строку по каждой записи с её стадией, причиной
останова/пробелом и первым расхождением с оракулом.

## Отчёт `rom-corpus` v1

`validateCorpusReport` / `parseCorpusReport` / `parseCorpusReportJson`
(ошибки — `CorpusReportValidationError`), `computeCorpusReportHash`:

- `schemaVersion: 1`, `format: "rom-corpus"`, `source { tool, version }`;
- `config { defaultFrames, region, oracleComparison, thresholds
  { stableFrames, dynamicFrames, inputResponseFrames }, artifactsDirectory }`
  (`artifactsDirectory` — label каталога артефактов или `null`, если артефакты
  не включены/не задан label);
- `summary { total, byKind { synthetic, homebrew, local }, started, menu,
  gameplay, failed, oracleCompared, oracleFramesMatched, oracleAudioEqual }`;
- `entries[]`: `{ id, title?, kind, rom { size, sha256, path? },
  config { frames, region, maxSteps }, input (нормализованный RetroPad-скрипт),
  emulator { stopReason, halted, frames, steps, cycles, capturedFrames } | null,
  frames [{ frame, width, height, sha256, displayEnabled }],
  milestones { starts, menu, gameplay, highest }, evidence { startsFrame,
  menuFrame, menuMode, stableRunFrames, gameplayFrame, dynamicFrames,
  inputChangeFrames, visibleFrames }, failure { category, detail } | null,
  oracle?: { engine, id, libraryVersion, framesRequested, framesCompared,
  framesMatched, firstDivergenceFrame, ramSnapshots, ramFirstDivergentFrame,
  ramDifferingBytes, audioEqual, audioFirstDivergingFrame, pcmRmsOracle,
  pcmRmsEmulator, pcmMaxAbsDelta, pcmBestLagSamples, cacheHit, cacheWritten,
  cacheKey }, artifacts?: [{ role, file, bytes, sha256, frame?, engine? }],
  warnings[] }`;
- `warnings[]` — предупреждения уровня корпуса (пропущенный/упавший оракул,
  ошибки артефактов).

Zod-схема проверяет не только поля, но и инварианты: монотонность стадий
`starts >= menu >= gameplay` и `highest`; `failure === null` только у gameplay;
записи ниже gameplay имеют `failure` (кроме `read-error`/`emulator-error`, где
`emulator === null`); кадры строго возрастают; `summary` и `byKind`/оракульные
счётчики точно совпадают с `entries`; id уникальны и безопасны.

## Классификация стадий

Порог по умолчанию: `stableFrames = 4`, `dynamicFrames = 4`,
`inputResponseFrames = 3`. Вход — очищенные кадры VDP (по SHA-256 RGBA и
`displayEnabled`), нормализованный скрипт ввода RetroPad, `stopReason`, `frames`,
`steps` (`classifyCorpusRun` — чистая функция):

1. **starts** — эмулятор сделал хотя бы 1 шаг и дошёл до кадра >= 1 без
   фатальной остановки (`returned`, `stop`, `trap`, `illegal`, `line-a/f`,
   `unsupported-opcode`, `division-by-zero`, `address-error`);
   `step-limit`/`cycle-limit` до первого кадра → `failed`/`step-limit`.
2. **menu** — есть видимый стабильный экран (`>= stableFrames` подряд
   одинаковых видимых кадров, `menuMode: "static"`), либо смена видимого кадра
   в пределах `inputResponseFrames` после события ввода (`"input-response"`).
3. **gameplay** — после меню есть серия `>= dynamicFrames` подряд идущих
   видимых кадров, каждый отличается от предыдущего, и её начало попадает в
   окно `[eventFrame, eventFrame + inputResponseFrames]` какого-либо события
   ввода. Динамика без ввода геймплеем не считается.

`failure.category`: `read-error`, `emulator-error`, `fatal-stop`, `step-limit`,
`no-display` (стартовало, но display так и не включён), `no-menu` (видимые
кадры есть, но нет стабильного экрана/реакции на ввод), `no-gameplay` (меню
достигнуто, но нет устойчивой динамики после ввода). `detail` — `stopReason`
или человекочитаемое пояснение.

## Ввод и оракул

- Ввод задаётся тем же `OracleInputScript` (`{ schemaVersion: 1, events: [{ frame,
  buttons[] }] }`), что и для оракула; кнопки маппятся в активный-low байт
  3-кнопочного контроллера (`retropadMaskToGenesisControllerByte`), поэтому
  `start/select/x/y/l/r` дают warning о parity и в эмуляторе игнорируются.
  Синтетика читает порт контроллера АКТИВНЫМ-LOW байтом (`move.b $A10003.l`),
  а не словом — word-доступ к нечётному адресу даёт настоящую 68000
  address-error.
- Событие ввода фиксируется при изменении маски кнопок относительно
  начального состояния «все отпущены» (`inputChangeFrames`), включая кадр 0:
  пустое первое событие `{ buttons: [] }` вводом не считается, а нажатие с
  кадра 0 открывает окно `[0, inputResponseFrames]`. Для `input-response`-меню
  нужен предыдущий видимый кадр, поэтому событие на кадре 0 даёт меню только
  через статический экран; `gameplay`-окно для события на кадре 0 при этом
  работает (старт динамики в пределах окна). `--cache-dir`/`cacheDir`
  валидируется внутри `workspace/traces/` даже без активной сверки с оракулом.
- Для оракула используется существующий `runDifferentialBench` (кэш
  `oracle-trace-cache`, побайтовая сверка кадров/звука); в отчёт попадает
  компактная сводка `oracle`, полный отчёт — в артефакт
  `differential-bench.json`. Отсутствие оракула/ошибка сверки не рушит корпус:
  запись остаётся с эмуляторной классификацией, добавляется warning.
- `runCorpus(options, deps?)` допускает внедрение `runEmulator`,
  `runDifferentialBench`, `runOracle`, `isOracleAvailable` для тестов без
  оракула.

## Manifest и синтетика

- `validateCorpusManifest`/`parseCorpusManifest` (`CorpusManifestValidationError`):
  `schemaVersion: 1`, `entries[]` со строгими полями `id` (безопасный
  идентификатор), `title?`, `kind: synthetic|homebrew|local`, `synthetic?`
  (`boot-only|menu-only|menu-gameplay|fatal-stop`), `romPath?` (только
  relative внутри workspace), `frames?`, `region?`, `input?`, `maxSteps?`,
  `compareOracle?`; уникальные id.
- `buildSyntheticCorpusEntries({ frames?, programs? })` детерминированно
  генерирует 64-КБ ROM (векторы, заголовок, 68k-код) без внешних файлов;
  `corpusEntryFromManifest` разворачивает запись manifest в `CorpusEntry`.

## Артефакты

`artifacts: { dir, label?, trace?, oracle? }` (CLI передаёт абсолютный путь
внутри `workspace/extracted/` и label `extracted/...`). Для каждой записи
создаётся `<dir>/<id>/`; имена файлов в отчёте — `<label>/<id>/<file>`.
Пишутся только вехи (+ последний кадр), не все кадры; PNG кодируется `pngjs`,
`HardwareTrace` — тем же `stringifyHardwareTrace`, что и CLI `hardware-trace`.
Путь артефактов проверяется на выход из каталога записи; артефакты и отчёты
лежат в gitignored `workspace/extracted/`.

## Тесты и границы

`tests/corpus.test.ts` (23 теста):

- чистая классификация: starts-only/no-display, статическое меню без
  геймплея, gameplay после ввода, input-response меню, динамика без ввода,
  событие ввода на кадре 0, первое пустое событие, fatal-stop/step-limit,
  валидация порогов;
- manifest: валидация, дубликаты, запрет `romPath` у synthetic, escape-пути,
  детерминированная генерация синтетики;
- `runCorpus`: синтетический корпус (3 starts / 2 menu / 1 gameplay / 1 failed),
  round-trip/валидация/детерминизм/хеш отчёта, подмена отчёта (summary,
  монотонность, `failure`↔`emulator`, порядок кадров, дубли id), ошибки чтения
  и `emulator-error` без падения корпуса, внедрённый оракул (сводка/ошибки/
  недоступен), артефакты эмулятора (PNG/`HardwareTrace`) и оракула (эталонный
  кадр + differential отчёт), валидация опций;
- CLI: синтетика + `--output`/`--artifacts`/`--trace`, manifest и
  `--include-local` на временном workspace, ошибки опций/путей;
- `skipIf(!duneAvailable)` — локальный Dune (4 кадра) с внедрением реального
  оракула: отчёт валиден, эмулятор идёт, `oracle` заполнен.

Границы: модуль живёт в `services/extractor/src/oracle/` и не импортируется в
Runtime/SDK/Contracts/Studio/Builder; `tests/boundaries.test.ts` проверяет его
наличие в Extractor и отсутствие пакета оракула в зависимостях/локе. ROM,
отчёты, артефакты и кэш не коммитятся.

## Ограничения 9.7

- Классификация — детерминированная эвристика по кадрам VDP и вводу, а не
  семантический разбор игры: статичный титульник/меню засчитывается как меню,
  анимационное меню без стабильной паузы — только по реакции на ввод; игры,
  которым нужен Start/6-кнопочный TH-протокол, в эмуляторе не получат это
  нажатие (parity warning). Стадия `gameplay` требует устойчивой динамики
  кадров сразу после события ввода; медленный/редкий скролл может не попасть
  в порог `dynamicFrames` (порог настраивается в API).
- Синтетика проверяет цепочку CPU→VDP→классификатор, но не заменяет реальные
  игры; `boot-only`/`fatal-stop` намеренно не доходят до меню.
- Оракульная сверка и артефакты оракула опциональны и требуют установленного
  dev-пакета; при `--oracle` без пакета CLI завершается ошибкой, в API ошибка
  сверки превращается в warning.
- `--oracle-frames` делает отдельный прогон оракула (не делит кэш с
  `runDifferentialBench`), поэтому включается только явно.
- Кэш и артефакты — локальные dev-данные в gitignored `workspace/traces/` и
  `workspace/extracted/`, в продукт/Remake Pack/Base Pack не входят.
