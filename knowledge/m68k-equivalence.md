# Дифференциальная эквивалентность и запасная интерпретация (Этап 11.4)

Дифференциальная сверка рекомпилированного M68k-ядра на HLE-системе (`runM68kHle`) с dev-only оракулом Genesis Plus GX на скриптах ввода и детерминированных fuzz-сценариях, плюс векторные исключения и запасная динамическая интерпретация нестатических случаев.

Модули:

- `services/extractor/src/core/m68k-hle-runtime.ts` — расширен: `exceptionMode: "halt" | "vector"`, запасная динамическая интерпретация (`fallback`, по умолчанию включена), снимки RAM (`captureRamFrames`), захват аудио-отпечатка (`audio`), журнал исключений (`exceptions[]`), отчёт `fallback`, проверка записи в RAM-код (`ramCodeRanges`).
- `services/extractor/src/core/m68k-linked-program.ts` — после `TRAP`/`ILLEGAL`/`LINE-A`/`LINE-F` обход продолжается по fallthrough (как после `STOP`): обработчик возвращается по `RTE` на следующую инструкцию (TRAP) либо после сдвига PC обработчиком (ILLEGAL/LINE-A/F).
- `services/extractor/src/oracle/differential-equivalence.ts` — dev-only стенд `runEquivalenceBench` и версионируемый отчёт `m68k-equivalence` v1 (zod-схема, `contentHash`, `parse*`/`validate*`/`stringify*`, `computeEquivalenceReportHash`, `buildEquivalenceFuzzInput`).
- `src/index.ts`, `src/cli-commands.ts` — CLI `equivalence`; у `recompile --link --run` флаги `--vector` и `--no-fallback`.

## Векторные исключения compiled-ядра (`exceptionMode: "vector"`)

По умолчанию HLE-рантайм сохраняет `halt`-режим (как у `M68kState`): `trap`/`illegal`/`line-a`/`line-f`/`division-by-zero` останавливают прогон. В режиме `vector` исключение доставляется по таблице векторов MC68000:

- 6-байтный кадр на активном стеке: `SR` (16 бит) и PC кадра (32 бита); из user-режима стек переключается на SSP; `SR`: `S=1`, `T=0`, маска прерываний сохраняется; PC берётся из `vector * 4`.
- Вектор и PC кадра определяются по `stopReason` и коду инструкции по `stopAddress`: `TRAP #n` → вектор `32+n` (PC следующей инструкции), `TRAPV` → `7` (следующая), `CHK` → `6` (следующая), `ILLEGAL` → `4` (адрес инструкции), `LINE-A` → `10` / `LINE-F` → `11` (адрес инструкции), деление на 0 → `5` (следующая).
- `Trace` (`SR.T`) проверяется после не-halt инструкции в `vector`-режиме: доставляется вектор `9` с PC следующей инструкции; как у `M68kState`, trace-шаг целиком стоит 34 такта (включая инструкцию и исключение; в динамическом fallback trace полностью реализован `M68kState`).
- Журнал `exceptions[]`: `{ step, frame, cycle, vector, kind, framePc, fromPc, fromSr }`, лимит `maxExceptionRecords` (по умолчанию 1000, `exceptionsTruncated` + warning).
- `address-error` и проверка привилегий (priv/trace) самим скомпилированным ядром не эмитируются; `address-error` compiled-ядра всегда останавливает прогон (даже при включённом fallback), а привилегии компилируемое ядро не проверяет; динамический `M68kState` (если fallback уже включён другим триггером) реализует `address-error` (14-байтный кадр) и trace полностью.
- Такты исключений: `TRAPV`/`TRAP`/`ILLEGAL`/`LINE-A/F`/`CHK` уже несут такты исключения от бэкендов; деление на 0 в halt-режиме бэкендов добавляет 4 такта, поэтому `vector`-режим добавляет 30 до 34 тактов MC68000. Паритет тактов/регистров/журнала исключений compiled- и динамического `M68kState`-шага закреплён тестом.

`recompile <rom> --link --run <frames> --vector` включает векторный режим при CLI-прогоне; `HLE run:` печатает `exceptions=N`.

## Запасная динамическая интерпретация (`fallback`)

Скомпилированное ядро статически исполняет только декодированные функции (`linked-core`). Нестатические случаи автоматически перехватываются HLE-рантаймом и исполняются полным интерпретатором MC68000 `M68kState` из `m68k-emulator.ts` на той же HLE-шине (`GenesisHleSystem`):

- Триггеры: `out-of-range` (PC вне скомпилированных функций, например сгенерированный/скопированный код в RAM), `indirect-bounds` (проверка цели косвенного перехода не прошла), `unsupported-opcode` (неподдерживаемая кодировка), а также запись в диапазоны из `ramCodeRanges` (самомодифицирующийся RAM-код: триггер `self-modifying-ram`). Шина `M68kState` в fallback тоже обёрнута проверкой `ramCodeRanges`, поэтому самомодификация, выполняемая уже динамически, также помечается (`selfModifiedRam`/причина).
- Состояние откатывается к началу инструкции (регистры/PC/такты/шаги), инструкция исполняется `M68kState.step()`, затем синхронизируются регистры/банки стека/PC/такты, продвигается HLE-система и снимаются кадры/снимки. В `vector`-режиме `M68kState` сам доставляет исключения по векторам.
- После включения fallback RAM-адреса (`0xE00000..0xFFFFFF`) исполняются динамически (самомодификация корректна); ROM-адреса снова пробуют скомпилированное ядро, а неизвестные ROM-адреса уходят в fallback по `out-of-range`.
- Автоматическая пометка в результате `runM68kHle`:
  - `fallback: { enabled, used, instructions, reasons[], triggers, addresses[], ranges[{startAddress,endAddress}], selfModifiedRam }`;
  - `addresses[]` — отсортированные уникальные адреса инструкций fallback, `ranges` — слитые 2-байтные диапазоны;
  - `warnings[]` — предупреждение `Fallback dynamic interpretation used for N instruction(s)...` и предупреждение о самомодификации RAM-кода;
  - `ramCodeRanges` задаются вызывающим кодом (в CLI/эквивалентности — RAM-функции связанного ядра; `initialMemory` нужен для начального размещения RAM-кода в тестах/прогоне).
- `fallback: false` отключает перехват (прежнее halt-поведение `out-of-range`/`indirect-bounds`/`unsupported-opcode`). Ошибка `ramCodeRanges` (не RAM-диапазон/пустой/перевёрнутый) — исключение.

## Снимки RAM и аудио-отпечаток HLE

- `captureRamFrames: number[]` — кадры оракула (0-based); HLE-снимок снимается, когда `machine.frame >= frame + 1` (после HLE-кадра `frame + 1`), и содержит `{ frame, hleFrame, size: 65536, sha256, base64 }`. Недостигнутые кадры в отчёте помечаются `missing-hle`.
- `captureAudio: true` — в результат добавляется `audio: { sampleRate, channels: 2, frames, bytes, sha256 }` (SHA-256 по little-endian Int16LE stereo PCMsample-based синтезатора).
- `vdpFrames`/`captureVdpFrames` — как в 11.3.

## Стенд `m68k-equivalence` v1

```ts
import { runEquivalenceBench } from "@ai-gen-reverser/extractor/oracle/differential-equivalence.js";

const report = await runEquivalenceBench({
  rom,
  frames: 30,
  region: "ntsc",
  scripts: [{ id: "run-right", input: { schemaVersion: 1, events: [{ frame: 0, buttons: ["right"] }] } }],
  fuzz: { scenarios: 2, seed: 0x5eed }, // false — без fuzz
  snapshotFrames: [0, 29],
  includeAudio: true,
  maxSteps: 7_500_000,
}, { runOracle }); // deps.runOracle подменяет оракул в тестах
```

- Сценарии: всегда `idle` (пустой ввод), затем `--input`-скрипты (`script-*`, до 16, id `^[A-Za-z0-9._:-]+$`) и `fuzz-1..N` (по умолчанию 2, 1..32). Fuzz-скрипт детерминирован: `seed = (fuzz.seed ^ Math.imul(index+1, 0x9e3779b1)) >>> 0`, mulberry32, события RetroPad только из 3-кнопочных кнопок `up/down/left/right/a/b`, длительности 1..6 кадров, первое событие на кадре 0.
- Ввод в HLE: маска RetroPad → структурированный 3-кнопочный геймпад Genesis (`retropadMaskToGenesisPadInput`, TH-протокол: `up/down/left/right/a/b/start`; `start`/`a` читаются на TH=0); непредставимые кнопки (`select/x/y/l/r`) игнорируются, стенд добавляет предупреждение `Input parity: ...`.
- Кадры: HLE рендерит все кадры `0..frames-1` (`captureVdpFrames`), сравниваются SHA-256 RGBA с дайджестами оракула (`compareFrameDigests`). HLE-кадр может отсутствовать при остановке до VBlank.
- RAM: сравниваются байты 64KB work RAM и SHA-256; отличия сворачиваются в диапазоны (`diffRamBytes`, `maxRamDiffRanges` по умолчанию 64).
- Аудио (этап 12.6): PCM сравнивается объективно через `diffAudioPcm` и огибающую по видеокадрам — метрики `rmsOracle/rmsHle/rmsRatio`, `maxAbsDelta/meanAbsDelta`, `envelope { frames, correlation, firstAudibleFrame } `, `alignment { bestLagSamples, correlation, windowStartSample, windowFrames } `; `tolerance` фиксируется в отчёте (`framesRelative 0.005`, `framesMinSlack 2`, `rmsRatioMin 0.6`, `rmsRatioMax 1.6`, `envelopeCorrelationMin 0.5`, `lagCorrelationMin 0.5`, `silenceRmsThreshold 1`). `equal = reasons.length === 0`; причины — `sample-rate`, `frames`, `rms`, `envelope`, `waveform`; тишина с обеих сторон эквивалентна. SHA-256 PCM остаётся диагностикой и не требуется для равенства (sample-based синтез приближённый).
- Вердикт сценария: `equivalent` (все сравненные кадры и все сравненные RAM-снимки совпали и все запрошенные RAM-снимки присутствуют — `compared`), `partial` (часть кадров или RAM совпала), `divergent` (ничего не совпало). `mismatches[]` — коды причин: `frames`, `ram`, `audio`, `missing-ram-snapshot`, `fallback-dynamic`; отсутствующий снимок всегда даёт `ram` и исключает `equivalent`/`fullyEquivalent`. `audio` — диагностический mismatch по метрикам и на вердикт `equivalent` не влияет.
- `summary`: число сценариев и вердиктов, `framesCompared/framesMatched/frameMatchRatio`, `ramSnapshotsCompared/ramSnapshotsMatched/ramMatchRatio`, `audioCompared/audioEqual`, `fallbackScenarios/fallbackInstructions`, `totalSteps/totalCycles`, `fullyEquivalent`.
- Отчёт `m68k-equivalence` v1: `schemaVersion: 1`, `format: "m68k-equivalence"`, `generator: "ai-gen-reverser/m68k-equivalence"`, `generatorVersion: "0.1.0"`, `oracle` (id/engine/packageVersion/libraryName/libraryVersion/apiVersion/wasmSha256/glueSha256), `rom { size, sha256 }`, `config { frames, region, snapshotFrames, includeAudio, maxSteps, fuzz { enabled, scenarios, seed } }`, `core` (entryAddress/счётчики/размеры TS/WASM), `scenarios[]` (id/kind/seed/input/inputEvents/verdict/mismatches/frames/ram/audio/execution), `summary`, `warnings`, `contentHash` (SHA-256 канонического JSON без `contentHash`). Валидация проверяет схему, согласованность сводки/сценариев, `inputEvents`, уникальность id, seed только у fuzz, лимиты и `contentHash`.
- Лимиты: `frames` 1..600 (по умолчанию 30), `maxSteps` 1..50 000 000 (по умолчанию `min(20_000_000, max(1_000_000, frames * 250_000))`), `fuzz.scenarios` 0..32, `seed` 0..4294967295, скриптов до 16, `snapshotFrames` минимум 1. Коллизии id скриптов с `idle`/`fuzz-N` и пустой `snapshotFrames` отклоняются ранней `EquivalenceBenchError` до компиляции/прогона. `includeAudio` по умолчанию true (44.1 кГц).

## CLI

```bash
node dist/index.js equivalence <rom-path> [frames] \
  [--input <file>]... [--no-fuzz | --fuzz <n>] [--seed <n>] \
  [--snapshot a,b] [--region ntsc|pal] [--max-steps <n>] [--no-audio] \
  [--output <path>]
```

- ROM и `--input` читаются только из `workspace/` (path-guard: в тестах с временным `WORKSPACE_PATH` пути должны быть абсолютными внутри workspace; относительные пути разрешаются от cwd), `--output` — только в `workspace/extracted/` (по умолчанию `workspace/extracted/<slug>/analysis/equivalence.json`, расширение `.json`).
- `--no-fuzz` несовместим с `--fuzz`/`--seed`; `--snapshot` — список неотрицательных номеров через запятую (границы проверяет стенд); `--region` по умолчанию `ntsc`; `--no-audio` отключает захват PCM; `--max-steps` 1..50000000.
- Печатает путь отчёта, сводку (`Scenarios`, `frames`, `RAM`, `audio`, `fallback`) и строку на сценарий; код 0 при любом вердикте, 1 — ошибки опций/путей/недоступный оракул.
- `recompile <rom> --link --run <frames> [--region ntsc|pal] [--vector] [--no-fallback]`: `--vector` включает векторные исключения, `--no-fallback` выключает динамический перехват; оба только с `--run`; печатает `exceptions=N` и `HLE fallback: ...`.

## Тесты и границы

- `tests/m68k-equivalence.test.ts`: векторные исключения TRAP#2/ILLEGAL/DIV0/TRAPV/CHK (TS+WASM, halt vs vector, лимит исключений, валидация опций), fallback для RAM-кода (`out-of-range`, пометки/диапазоны/предупреждение, `fallback:false`), самомодификация RAM-кода через `ramCodeRanges`, снимки RAM/аудио, стенд с подменённым оракулом (эквивалентный/дивергентный/недостигнутые снимки, fuzz-детерминизм, ошибки опций, валидация/подмена `contentHash`), реальный оракул (`skipIf`) и CLI-валидация/`skipIf`-прогон.
- `tests/cli-recompile.test.ts`: `--vector`/`--no-fallback` и конфликты флагов.
- Оракул и стенд остаются dev-only в `services/extractor/src/oracle/`; в Runtime/Studio/Builder и продукт они не импортируются.

## Ограничения 11.4

- `address-error` и привилегии/trace скомпилированного ядра не доставляются векторами: `address-error` compiled-ядра всегда halt (fallback его не перехватывает), привилегии не проверяются, `trace` в compiled-ядре реализован пост-проверкой с 34 тактами на шаг (паритет с `M68kState`); полный 14-байтный кадр `address-error`/trace работают в `M68kState` (эмулятор/динамический fallback, если он уже включён другим триггером).
- Линкер статически сканирует только именованные системные векторы `0..31`; авто-векторы `TRAP #n` (32..255) попадают в ядро через явные `extraEntryPoints`/вызовы, иначе обработчик исполняется через fallback (с автоматической пометкой).
- Нулевое первое слово RAM-кода и неподдерживаемые кодировки не декодируются; fallback исполняет их динамически, но `unsupported` внутри RAM-кода остаётся `M68kState`-путём. Самомодификация ROM невозможна (записи игнорируются), самомодификация RAM-кода отслеживается только при переданных `ramCodeRanges`.
- HLE-такты, VDP-тайминги и sample-based звук приближённые: точное совпадение кадров/аудио с оракулом на сложных играх не гарантируется; стенд измеряет доли совпадения и фиксирует первые расхождения. Ввод HLE — 3-кнопочный контроллер с TH-протоколом, включая `start` (без 6-кнопочного/мыши/голосования); непредставимые кнопки `select/x/y/l/r` в скриптах игнорируются с предупреждением.
- Fuzz-сценарии — конечные детерминированные скрипты ввода, не покрытие всех ветвей; лимиты `maxSteps`/`frames` могут дать `step-limit` и недостигнутые RAM-снимки.

### Этап 12.6: результат на Dune

- Локальная сверка с оракулом: `equivalence` 60 кадров — `equivalent`, кадры 60/60, RAM 1/1,
  аудио `equal: true` (RMS ratio 0.991, огибающая 0.9999, лаговая корреляция 0.9999);
  420 кадров — 0 расхождений VDP-дайджестов, 0 отличий байт RAM, музыка стартует на кадре 365,
  PCM 309098 vs 309097 stereo-кадров (RMS 0.97, огибающая 0.99, лаговая корреляция 0.75).
- `m68k-equivalence` схема расширена `audio.metrics`, `audio.tolerance`, `audio.reasons`;
  оракул для аудио-сравнения вызывается с `includeAudioWav: true`, HLE результат содержит
  `audio.pcmBase64` рядом с отпечатком. Оракул нормализует work RAM побайтовым swap 16-битных
  слов (`normalizeOracleWorkRam`) перед снимками/трассами (см. `knowledge/oracle.md`).
