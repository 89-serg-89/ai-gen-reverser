# Производительность Runtime, headless-режим и корпус в браузере (Этап 12.5)

Документ описывает оптимизации точной копии до 60 fps, бюджеты размера/старта,
headless-режим браузерного рантайма и корпусный прогон ROM через точное ядро
(этап 12.5). Базовая модель сцены `native` — в [native-scenes.md](native-scenes.md).

## Батч-исполнение `NativeCoreSession`

Раньше `NativeCoreSession.runFrame` вызывал `core.run(..., { maxSteps: steps + 1 })` на
каждую инструкцию: накладные расходы на 25 `WebAssembly.Global` (через `Map`/строки) +
граница JS↔WASM давали ~20–30 fps на Dune. С 12.5:

- `packages/runtime/src/core/native-core-wasm.ts`: глобалы кэшируются прямыми ссылками
  (`d0..d7,a0..a7,sr,pc,usp,ssp,steps,cycles,halted,stopReason`), без `Map.get`/строк на
  шаг; добавлен `getCycles()` — чтение текущего `cycles` WASM-ядра (в т.ч. из JS-импортов
  памяти во время `run`).
- `packages/runtime/src/core/native-core-session.ts` (halt-режим, `getCycles` есть):
  - батч исполняется через один `core.run(memory, state, { maxSteps, maxCycles })`;
  - бюджет батча (`maxCycles`) ограничен ближайшей границей события:
    VDP-строка (`GenesisVdp.cyclesUntilNextLineBoundary()` — HBlank/VBlank/кадр),
    таймер (`timers.nextEventIn()`) и граница кадра HLE; последняя инструкция может
    пересечь границу, после чего батч завершается;
  - HLE-машина лениво догоняется (`machine.tick(delta)`) перед каждым обращением
    ядра к памяти (JS-импорты `read*/write*`) и в конце батча; суммарно это те же тики,
    что и пошагово (VDP/таймеры/звук аддитивны), поэтому шаги/такты/регистры/VDP-кадр и
    прерывания совпадают с пошаговым исполнением (`tests/native-mode.test.ts` сверяет с
    `runM68kHle`);
  - батч отключается (одиночный шаг), если есть ожидающий (даже замаскированный)
    interrupt (`pendingInterruptLevel() !== 0`), в `exceptionMode: "vector"` (трассировка
    и векторные исключения требуют пошаговой пост-проверки), либо у ядра нет `getCycles`.
  - `STOP`-ожидание и обработка прерываний/исключений/лимитов остались прежними.
- Локальный Dune в Node headless: ~146 fps (`~6.8 ms/кадр`) без захвата звука и
  ~159 fps (`~6.3 ms/кадр`) с `captureAudio` (ранее ~27 fps); цель 60 fps закрыта с
  запасом. Браузерный профайлинг (реальный Canvas/WebAudio/AudioWorklet) не входит в
  замеры.

## Headless-прогон без DOM (`runNativeHeadless`)

`packages/runtime/src/remake/native-headless.ts` (браузерно-безопасно; экспортируется из
`@ai-gen-reverser/runtime`):

```ts
runNativeHeadless({
  rom, wasm, frames: 120,
  region?: "ntsc" | "pal",
  controller?: "3-button" | "6-button",
  exceptionMode?: "halt" | "vector",
  entryPoint?, captureAudio?, initialInputMask?, maxStepsPerFrame?, maxFrames?,
  inputMasks?: number[],          // 12-битные маски по кадрам; нет значения → initialInputMask (или 0)
  digest?: "all" | "none" | number[], // по умолчанию "all"
  now?: () => number              // инъекция часов для timing
})
```

Возвращает `NativeHeadlessResult`:

- `framesRun`, `steps`, `cycles`, `halted`, `stopReason` (`frame-limit` — пройдено
  запрошенное число кадров без halt; иначе причина остановки ядра, например `stop`,
  `step-limit`, `address-error`);
- `digests[] { frame, width, height, sha256, displayEnabled }` — SHA-256 RGBA-пикселей
  (как `frameDigests` корпуса), `final` — последний кадр (хешируется и при `digest:"none"`);
- `audio { samples, bytes, sha256, rms }` — при `captureAudio: true` (Int16 stereo PCM,
  `samples` — число Int16-значений);
- `timing { createMs, runMs, totalMs, msPerFrame, fps }` — только при переданном `now`
  (`createMs` — загрузка/инстанцирование WASM и создание сессии; `runMs` — исполнение
  кадров; `msPerFrame = runMs / framesRun` без startup, `fps = 1000 / msPerFrame`;
  при `digest: "all"`/`captureAudio` в `runMs` входит и хеширование кадров/PCM).
- `initialInputMask` — 12-битная маска по умолчанию для кадров без значения в
  `inputMasks` (и для всех кадров, если `inputMasks` не задан); явный `inputMasks[i]`
  перекрывает её на кадре `i`. `maxFrames` передаётся в `NativeCoreSession` (при
  достижении — halt `frame-limit`).
- Валидация: непустые ROM/WASM, `frames` 1..`MAX_HEADLESS_FRAMES` (28000), `inputMasks` —
  массив целых 12-битных масок `0..0xfff`, `digest` — `"all"`/`"none"`/массив
  неотрицательных номеров кадров, иначе исключение.

## Headless-режим браузерного рантайма

`?headless=1&frames=N[&audio=1]` (`packages/runtime/src/remake/main.ts`): после загрузки
пака и наличия сцены `native` синхронно исполняет `runNativeHeadless` (без ремейк-UI,
Canvas, RAF, звукового вывода и сети) и завершает `boot()`. Результат — в
`window.__remakeDebug`:

- `isHeadless() => true`, `getMode() => "fidelity"`, `setMode() => false`;
- `getHeadlessReport()` → `NativeHeadlessResult` (или `{ error }` при ошибке/отсутствии
  сцены `native`); `digest: "none"` (считается только `final`), `captureAudio` выключен
  по умолчанию (`audio=1` включает PCM-дайджест, если сцена не запретила `captureAudio`);
  `native.maxFrames` сцены прокидывается как `maxFrames`;
- `getNativeState()` → тот же отчёт; `#status` содержит `Headless: <game> · frames N ·
  ok|halted: <reason> · final <sha256 prefix>`; `getError()` отдаёт текст ошибки.
- Некорректный `frames` (не целое/вне 1..28000) — ошибка в отчёте/статусе, а не молчание.
- Обычный режим (`?mode=fidelity`, `?demo=1`, переключатель) не изменился;
  `__remakeDebug.isHeadless()` в нём возвращает `false`.

## Бюджеты размера и старта

### Сборка (`build.json`)

`services/builder/src/remake-build.ts`:

- `RemakeWebBudgets { maxRuntimeBytes, maxIndexBytes, maxEmbeddedDataUrlBytes,
  maxBaseCoreDataUrlBytes }`, значения по умолчанию `DEFAULT_REMAKE_WEB_BUDGETS`:
  12 МиБ / 64 КиБ / 10 МиБ / 8 МиБ. Переопределение — `buildRemakeWeb({ budgets })` /
  `resolveRemakeWebBudgets` (положительные целые, иначе ошибка).
- `collectBaseCoreBundleAssets` встраивает в `runtime.js` только файлы, реально нужные
  рантайму: `assets/core/exact-core.json`, `linked-core.json`, WASM-ядро и ROM-образ
  (по манифесту `exact-core`). Тяжёлые `program.linked.json`/`program.linked.ts` (IR/TS)
  остаются локальными в Base Pack и в `runtime.js`/`build.json` не попадают (для Dune
  это десятки мегабайт экономии).
- `build.json.budgets = { limits, actual { runtimeBytes, indexBytes,
  embeddedDataUrlBytes, baseCoreDataUrlBytes }, withinBudget, violations[] }`;
  превышения дублируются в `warnings` строкой `Web build budget exceeded: ...`.
  `evaluateRemakeWebBudgets` — чистый расчёт (экспортируется вместе с `remake-build`).

### Старт и кадр (`browser-corpus`)

`services/extractor/src/oracle/browser-corpus.ts`:

- `DEFAULT_BROWSER_CORPUS_BUDGETS = { maxStartupMs: 2000, maxFrameMs: 1000/60 }`.
- `startupMs` — `timing.createMs` (загрузка/инстанцирование WASM + сессия), `frameOk` —
  `msPerFrame <= maxFrameMs` (где `msPerFrame = runMs / framesRun`, без старта);
  результат по записи: `performance { startupMs, runMs, totalMs, msPerFrame, fps,
  budgets { maxStartupMs, maxFrameMs, startupOk, frameOk, withinBudget } }`;
  превышения добавляются в `warnings` записи (`budget: startup ...`/`budget: frame ...`)
  и агрегируются в `report.warnings` с префиксом `<entry id>: `; `summary.withinBudget`
  считает записи в рамках обоих бюджетов.
- Старт-бюджет не включает холодную JIT-компиляцию WASM при первом вызове V8: она
  попадает в `runMs`/`msPerFrame`/`fps` (поэтому одно-кадровый `fatal-stop` на синтетике
  может показать завышенный `msPerFrame`); это осознанное разделение startup vs
  steady-state.

## Корпус в браузерном рантайме (`corpus --browser`)

`services/extractor/src/oracle/browser-corpus.ts`: `runBrowserCorpus(options, ...)`
компилирует для каждой записи `compileLinkedCore(rom, {})` и исполняет WASM через
`runNativeHeadless` (тот же путь, что у браузерной точной копии) без DOM/Canvas. Для
каждой записи используется входной скрипт `OracleInputScript` (RetroPad-маска
переводится в 12-битную маску `InputState`: up/down/left/right/a/b/start/x/y,
`l→z`, `r→mode`) и классификатор стадий `src/oracle/corpus.ts` (`starts/menu/gameplay/
failed`, пороги, `failure`); `stopReason` ядра `out-of-range`/`indirect-bounds`/`halted`
нормализуется в `unsupported-opcode` (fatal), отсутствие halt — `frame-limit`.

Отчёт `browser-corpus` v1 (zod-схема, `validateBrowserCorpusReport`/
`parseBrowserCorpusReport*`/`stringifyBrowserCorpusReport`/`BrowserCorpusReportValidationError`):

```jsonc
{
  "schemaVersion": 1,
  "format": "browser-corpus",
  "source": { "tool": "ai-gen-reverser", "version": "0.1.0" },
  "config": { "frames": 30, "region": "ntsc", "thresholds": { ... },
              "budgets": { "maxStartupMs": 2000, "maxFrameMs": 16.6667 }, "measured": true },
  "summary": { "total": 4, "byKind": { "synthetic": 4, "homebrew": 0, "local": 0 },
               "started": 3, "menu": 2, "gameplay": 1, "failed": 1,
               "measured": 4, "withinBudget": 3 },
  "entries": [{
    "id": "synthetic-menu-gameplay", "kind": "synthetic",
    "rom": { "size": 65536, "sha256": "..." },
    "config": { "frames": 30, "region": "ntsc" },
    "input": { "schemaVersion": 1, "events": [...] },
    "browser": { "framesRun": 30, "steps": 0, "cycles": 0, "halted": false,
                 "stopReason": "frame-limit", "interrupts": 0, "exceptions": 0,
                 "audio": { "samples": 0, "bytes": 0, "sha256": "...", "rms": 0 } },
    "frames": [{ "frame": 0, "width": 320, "height": 224, "sha256": "...", "displayEnabled": true }],
    "milestones": { ... }, "evidence": { ... }, "failure": null,
    "performance": { ... },
    "warnings": []
  }],
  "warnings": []
}
```

- `measure: false` (или отчёт без `performance`) — детерминированный режим без timing;
  `measure: true` (CLI по умолчанию) добавляет `performance`. `captureAudio` добавляет
  `audio` в `browser`.
- Ошибки чтения/компиляции/прогона не роняют корпус: запись получает `browser: null`,
  `milestones.highest = "failed"` и `failure` (`read-error`/`emulator-error`).
- CLI: `corpus --browser [--audio] [--max-startup-ms <ms>] [--max-frame-ms <ms>]` плюс
  общие опции сборки корпуса (`--frames`, `--region`, `--no-synthetic`, `--include-local`,
  `--rom`, `--manifest`, `--output`). `--browser` несовместим с `--oracle`, `--no-cache`,
  `--cache-dir`, `--artifacts`, `--trace`, `--oracle-frames`; `--audio` и `--max-*-ms`
  требуют `--browser` (ошибка, код 1). Вывод: `Browser corpus:`, `Milestones:`,
  `Budgets: within budget X/Y (...)`, строки записей с `startup/frame/fps`, `Warning:`
  из `report.warnings` (агрегированные предупреждения записей), сохранение отчёта в
  `workspace/extracted/`.
- Синтетический `menu-gameplay` использует кнопку `B` (видна при TH=1 в HLE-паде,
  синхронно с сырым байтом эмулятора), поэтому классификация браузерного корпуса на
  синтетике совпадает с эмулятором.

## Тесты

- `tests/runtime-headless.test.ts`: `runNativeHeadless` (кадры/дайджесты/детерминизм/
  режимы `digest`, `inputMasks`/`initialInputMask`, `maxFrames`, PCM-дайджест, ранняя
  остановка, timing с инъекцией часов, валидация, переход через `2^32` без `cycle-overflow`), `getCycles`/
  `loadNativeCoreWasm`; `skipIf`-тест Dune (120 кадров с `captureAudio`, `fps >= 60`,
  `startup <= 2000 ms`, звук захвачен).
- `tests/browser-corpus.test.ts`: синтетический корпус (`starts 3/menu 2/gameplay 1/
  failed 1`), валидация/round-trip/подмена отчёта, совпадение классификации с
  эмулятором, замеры/бюджеты (включая тесные лимиты `startupOk/frameOk:false` и
  агрегацию `warnings`)/audio/read-error/compile-error/runtime-error/валидация
  опций/kind/title, CLI `corpus --browser` (обычный и с `--max-startup-ms/--max-frame-ms`)
  и конфликты `--oracle`/`--audio`/`--no-cache`.
- `tests/native-mode.test.ts` (12.5): `embedded.baseCore.assets = 4` (без IR/TS),
  `budgets.withinBudget = true`, `?headless=1&frames=3` (без RAF, `getHeadlessReport`,
  детерминированный финальный хеш, без сети), ошибки `frames=0` и отсутствия ассетов
  ядра (`Headless недоступен`).
- `tests/remake-build.test.ts`: `build.json.budgets` в обычной сборке, превышения лимитов
  (`runtime`/`index`/`embedded data URLs`/`base core data URLs`), `resolveRemakeWebBudgets`,
  `evaluateRemakeWebBudgets`, битый `exact-core.json` в base.
- `tests/boundaries.test.ts` (12.5): `native-headless.ts` в Runtime без Node/DOM,
  `main.ts` подключает headless, батч/`maxCycles`/`cyclesUntilNextLineBoundary` (без `cycle-overflow`),
  `browser-corpus.ts` в Extractor использует `runNativeHeadless` (не дублирует сессию),
  бюджеты в Builder.

## Ограничения 12.5

- Замеры fps — в Node headless (тот же WASM/HLE-код, без DOM/Canvas/WebAudio): реальный
  браузерный Canvas 2D/`ScriptProcessorNode`/аудио-очередь добавляют накладные расходы,
  не входящие в бюджет `maxFrameMs`; профайлинг в реальном браузере не автоматизирован.
- `runNativeHeadless`/`?headless=1` не создают аудио-устройство и не рисуют Canvas:
  проверяются дайджесты VDP-кадров и PCM (если включён захват), а не слышимый/видимый
  вывод; `?headless=1` не поддерживает входной скрипт (маска 0) — для корпуса с вводом
  используется `runNativeHeadless({ inputMasks })`/`corpus --browser`.
- Батч-исполнение включено только в `exceptionMode: "halt"` и при отсутствии ожидающих
  прерываний; `exceptionMode: "vector"` остаётся пошаговым (точная трассировка).
- Бюджеты — эвристические пороги (12/64 КиБ/10/8 МиБ; startup 2000 ms; кадр 16.67 ms),
  а не гарантия на любом устройстве; превышение размера даёт предупреждение и
  `withinBudget: false`, а не блокирует сборку.
- `corpus --browser` компилирует linked-ядро для каждой записи при каждом запуске (без
  кэша) и не пишет артефакты кадров/трасс; классификация наследует ограничения
  `knowledge/corpus.md`, а точность HLE/звука — 12.1–12.4.
- Счётчики тактов и шагов в WASM-ядре по-прежнему 32-битные (`i32`) ради скорости и
  ABI, но `NativeCoreSession` и загрузчики (`loadNativeCoreWasm`, `loadM68kWasmModule`)
  хранят полные значения в JS (`number`, точно до `2^53`) и передают в WASM младшие
  32 бита. Экспорт `run` получает относительные бюджеты шагов/тактов (остаток от базы,
  зажатый в `0..2^31-1`; `maxCycles=0` в JS-API означает «без лимита» и отображается в
  бюджет `2^31-1` тактов на вызов, при исчерпании — `cycle-limit` и продолжение следующим
  вызовом); целевые значения считаются как `счётчик + бюджет` в i32. Сравнения
  лимитов/refresh разностные, в окне `2^31`: остановка при
  `(steps - targetSteps) <u 0x80000000`, `(cycles - targetCycles) <u 0x80000000`,
  срабатывание refresh при `(cycles - refreshCycles) <u 0x80000000`; поэтому пересечение
  границы `2^32` (включая точное кратное) не ломает лимиты, а один вызов `run` исполняет
  не более `2^31-1` шагов и `2^31-1` тактов бюджета (плюс перелёт одной инструкции;
  бюджет батча сессии ограничен границей строки/таймера/кадра и заведомо меньше). После вызова полные счётчики восстанавливаются по беззнаковой разности
  младших 32 бит; `getCycles()` возвращает непрерывное значение и внутри `run`. Длинная
  игра больше не упирается в `cycle-overflow` на ~9.3 мин NTSC; `MAX_HEADLESS_FRAMES = 28000`
  остаётся предохранителем синхронного headless-прогона (защита от чрезмерно долгого
  удержания потока/stdio-сервера), не связанным с переполнением.
  `interrupts`/`exceptions` в `NativeHeadlessResult` — длины журналов (ограничены
  `maxInterruptRecords`/`maxExceptionRecords` сессии, по умолчанию 1000).
