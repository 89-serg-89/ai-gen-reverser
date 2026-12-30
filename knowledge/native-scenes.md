# Сцены `native` и режим точной копии в браузере (Этап 12.4)

Точная копия ROM исполняется в браузерном Runtime **без M68k-интерпретатора**:
скомпилированное WASM-ядро (`program.linked.wasm` из `linked-core`) запускается поверх
браузерной HLE-системы Genesis (VDP/звук/ввод/SRAM/регионы). Extractor по-прежнему
владеет компиляцией, ROM и эталонным эмулятором; Runtime получает только готовые
ассеты ядра, встроенные в статическую сборку.

## Контракт сцены `native` (`packages/contracts/src/remake-pack.ts`)

`remakeSceneSchema` расширен `kind: "native"` и полем `native` (`remakeNativeSceneSchema`):

```jsonc
{
  "id": "native",
  "kind": "native",
  "title": "Точная копия",
  "native": {
    "artifact": "assets/core/exact-core.json", // путь к манифесту exact-core (base-only)
    "region": "ntsc",                          // "ntsc" | "pal", по умолчанию ntsc
    "controller": "3-button",                  // "3-button" | "6-button"
    "exceptionMode": "halt",                   // "halt" (по умолчанию) | "vector"
    "entryAddress": 512,                       // опционально (чётный), иначе reset-вектор ROM
    "maxFrames": 3600,                         // опционально, лимит кадров сессии
    "captureAudio": true                       // по умолчанию true
  }
}
```

- `native` обязателен для `kind: "native"` и запрещён у остальных сцен; native-сцена
  не может объявлять `background`, `levelId` и `sprites`.
- `native.artifact` — безопасный относительный путь; это **base-only** ассет
  (`base/assets/core/...`), а не ассет `RemakePack`, поэтому `requireAsset` для него не
  применяется (сам автор пака/сборщик проверяет встроенные ассеты ядра).
- `GameConfig.remake.native` (`packages/contracts/src/types.ts`) управляет автосозданием
  сцены при экспорте: `enabled` (по умолчанию true), `sceneId` (по умолчанию `native`),
  `title`, `region`, `controller`, `exceptionMode` (`halt` по умолчанию | `vector`), `entryAddress` (чётный),
  `maxFrames`, `captureAudio`. Сцена добавляется только при наличии `files.romImage` в `exact-core`;
  `enabled:false` отключает её (и web-сборка не встраивает core/ROM-ассеты). Некорректный/занятый `sceneId` даёт предупреждение, сцена не создаётся.
- Сериализуемая валидация: `parseRemakePack`/`validateRemakePack`, `parseBasePackJson`
  (Base Pack хранит native-сцену внутри неизменяемого `remake.scenes`).

## Образ ROM в `exact-core` v1

Для HLE-памяти браузерному ядру нужен образ ROM (данные/векторы/окно Z80), а не только
код и сегменты данных. Обратно совместимое расширение `exact-core` v1:

- `files.romImage?: { file, bytes, sha256 }` (`EXACT_CORE_ROM_FILE = "program.linked.rom"`),
  опционален (старые артефакты 11.5 валидны, но не дают точной копии).
- `buildExactCoreArtifact(compiled, { rom })` (`services/extractor/src/core/exact-core.ts`)
  добавляет `romImage` и возвращает `romImage: { file, content }`; `writeLinkedCoreAot`
  (`recompile --link`, `extract-all`) пишет `program.linked.rom` в `extracted/<game>/core/`
  (только внутри `workspace/extracted/`, локально, `.gitignore`).
- `exportRemakePack` переносит `romImage` в Base Pack как base-only ассет
  `remake/base/assets/core/program.linked.rom` (`kind: "core"`, SHA-256/размер);
  в `RemakePack.assets` и `base.remake.assets` его нет.
- `Raw` ROM в git/публичный пакет не попадает; это производный локальный артефакт
  пользователя (как и остальные файлы `assets/core/`). Правовой контур не меняется:
  публикуется semantic-remake или сборка из своего ROM.

## Runtime: модули

- `packages/runtime/src/core/z80.ts`, `core/genesis-sound.ts`, `core/hle-genesis.ts` —
  перенесены из Extractor (12.4): браузерно-безопасные Z80-интерпретатор, звуковая
  подсистема (ROM-окно Z80, handshake 68k↔Z80, делегирование `GenesisAudioHardware`) и
  `GenesisHleSystem`/`HleInterruptController`/`HleTimerController`. Extractor-файлы
  `core/{z80,genesis-sound,hle-genesis}.ts` — тонкие реэкспорты `@ai-gen-reverser/runtime/core/*.js`.
  В `GenesisHleSystem` добавлен `setFrameInput(frame, input)` для интерактивного ввода:
  запись входа кадра и немедленное применение, если кадр текущий.
- `packages/runtime/src/core/native-core-wasm.ts` — `loadNativeCoreWasm(wasm)`:
  ABI-загрузчик скомпилированного WASM-ядра (`WebAssembly.Module/Instance`, imports
  `env.read*/write*`, globals `d0..d7,a0..a7,sr,pc,usp,ssp,steps,cycles,halted,stopReason`,
  экспорт `run(stepBudget, cycleBudget)` — относительные бюджеты на вызов), без IR/декодера/Node-builtins.
- `packages/runtime/src/core/native-core-session.ts` — `NativeCoreSession`:
  - `new NativeCoreSession(rom, core, options)` — HLE-система с регионом/таймингом,
    начальным состоянием из векторов ROM (`SSP`/`PC`, `SR=0x2700`), `entryPoint`,
    `controller` (`3-button`/`6-button`), `captureAudio`, `maxFrames`,
    `maxStepsPerFrame` (по умолчанию 2 000 000), `exceptionMode: "halt" | "vector"`;
  - `runFrame(inputMask?)` — исполняет ровно один кадр (до следующей границы
    `cyclesPerFrame`), доставляет принимаемые прерывания (6-байтный кадр, переключение
    SSP/USP), обрабатывает `STOP` с пробуждением по VDP/таймеру/границе кадра, продвигает
    VDP/звук/таймеры на такты каждой инструкции; возвращает
    `{ frame, rendered: VdpRenderedFrame, halted, stopReason, steps, cycles, interrupts, exceptions }`;
  - `stateSnapshot()`, `registers`, `frame/steps/cycles/isHalted/stopReason`,
    `takeCapturedAudio()` (Int16 stereo PCM с прошлого вызова, сбрасывает захват);
  - вход — 12-битная маска `InputState`, конвертируемая в геймпад 1 (`3/6` кнопок);
  - `exceptionMode: "vector"` доставляет `TRAP/TRAPV/CHK/ILLEGAL/LINE-A/F/DIV0` и trace
    по таблице векторов (как HLE Extractor); по умолчанию `halt`.
  - **Fallback не встроен:** динамический интерпретатор `M68kState` остаётся только в
    Extractor. При `out-of-range`/`indirect-bounds`/`unsupported-opcode`/`address-error`
    сессия честно останавливается (`halted: true`, `stopReason`), статус браузера
    показывает причину; `maxFrames`/`maxStepsPerFrame` дают `frame-limit`/`step-limit`.
- `packages/runtime/src/remake/native-assets.ts` — `loadNativeCoreAssets(native, store)`:
  читает только встроенные `data:` URL (сеть в рантайме запрещена), декодирует
  `exact-core.json`, проверяет `linked-core.json`/WASM/ROM по размерам и SHA-256
  (чистый `sha256Hex` из `contracts/content-hash`), требует `files.romImage`, возвращает
  `{ manifest, wasm, rom, paths }`; ошибки — `NativeCoreAssetError` с понятным текстом.
- `packages/runtime/src/remake/native-audio.ts` — `NativeAudioQueue` (кольцевой буфер
  stereo Float32 с отбрасыванием переполнения), `attachNativeAudioOutput` (WebAudio
  `ScriptProcessorNode`; CSP `/remake/<game>/` включает `'wasm-unsafe-eval'` для WASM
  и `blob:` для AudioWorklet-модуля `attachBrowserAudioOutput`),
  `pumpNativeAudio(audio, output)` (забирает захваченный PCM HLE-железа и кладёт в очередь).
- `packages/runtime/src/remake/function-dispatcher.ts` (17.5) — диспетчер функций
  `native/open/override`: `createFunctionDispatcher(plan, { handlers, nativeProvider? })`;
  `native` доступен только в `local-oracle` (локальный оракул точного ядра), в
  `published-remake` — только `open`/`override` (`knowledge/function-dispatch.md`).
- `packages/runtime/src/remake/main.ts`:
  - `?mode=fidelity|remake` (и `?fidelity=1`) выбирает стартовый режим; по умолчанию
    `remake`; кнопка `#mode-button` в `index.html` переключает режимы на лету
    («Режим: Точная копия» ↔ «Режим: Ремейк»), сессия exact-core создаётся лениво и переиспользуется;
  - в `fidelity` каждый `requestAnimationFrame` вызывает `session.runFrame(inputMask)`,
    рисует VDP-кадр через `drawVdpFrameToCanvas` (Canvas 2D) и отдаёт PCM в
    `nativeAudio`; при `maxFrames/halt` статус показывает причину;
  - при отсутствии/повреждении ассетов ядра переключение возвращает `false` и остаётся
    `remake` (предупреждение в консоль/статус; `?mode=fidelity` не ломает загрузку);
  - `__remakeDebug` расширен `getMode()`, `setMode(mode)`, `getNativeState()` (для
    headless-тестов/валидации); `getLogicState()` по-прежнему `null`.

## Builder: экспорт и статическая сборка

- `exportRemakePack` после успешного переноса `exact-core` добавляет сцену `native`
  (см. `GameNativeSceneConfig`) в `extractedPack.scenes`; `base.json`/`pack.json`
  содержат её в `scenes[]`, при этом base-only файлы ядра в `RemakePack` не попадают.
  При `remake.native.enabled: false` сцена не создаётся, а `buildRemakeWeb` не встраивает
  core/ROM-ассеты в `runtime.js` (публикуемая сборка не содержит ROM-образа; локальный
  Base Pack в `workspace/extracted/` при этом не меняется).
- `buildRemakeWeb` (`services/builder/src/remake-build.ts`) при наличии в паке сцены
  `kind: "native"` дополнительно встраивает base-only ассеты `kind: "core"` в `assets`
  виртуального bundle (`data:` URL) для `runtime.js`; без native-сцены core-ассеты не
  встраиваются (ROM-образ не раздувает обычную remake-сборку);
  `build.json.embedded.baseCore = { assets, assetBytes, dataUrlBytes }`
  (поле появляется только при наличии ассетов ядра; `embedded.assets` по-прежнему
  считает только ассеты `RemakePack`). Сборка остаётся самодостаточной: сеть не нужна.

## Тесты

- `tests/native-mode.test.ts`: валидация native-сцены/`remakeNativeSceneSchema` (негативы комбинаций, чётность `entryAddress`, отсутствие требования `artifact` в `assets[]`), `romImage` в `exact-core` v1 (наличие/обратная совместимость), `NativeCoreSession` против `runM68kHle` (шаги/такты/PC/SR/frame, VDP-кадр, красный backdrop, живой ввод `mask → геймпад`, PCM захват) и отдельные ветки сессии: `exceptionMode: "vector"` (`TRAP #2` вектор 34 + RTE) vs `halt` (`stopReason:"trap"`), VBlank-прерывание (уровень 6/вектор 30, банк стека), `STOP` с пробуждением и halt `stop` при маске 7, `frame-limit`/`step-limit`, `out-of-range`, нечётный SP → `address-error`, валидация `initialInputMask`/`entryPoint`/`exceptionMode`/`maxStepsPerFrame`; негативы `loadNativeCoreAssets` (размер/SHA-256 WASM и ROM, манифест без `romImage` с пересчитанным `contentHash`, сетевой URL, отсутствующий ассет, percent-encoded байты и хвостовой `%`), `NativeAudioQueue` (чётность/переполнение/`droppedFrames`/`read`/`clear`) + `pumpNativeAudio`, `collectBaseCoreBundleAssets` (небезопасный/отсутствующий путь), `exportRemakePack` (`enabled:false` → нет native-сцены и `baseCore`/ROM в `runtime.js`, занятый/невалидный `sceneId`, кастомные поля `exceptionMode`/`region`/`controller`/`entryAddress`/`maxFrames`/`captureAudio`), экспорт native-сцены и ROM-образа в base-only, `buildRemakeWeb` (`embedded.baseCore`, встраивание `data:application/octet-stream` при native-сцене), headless-исполнение `?mode=fidelity` (статус, кадр 320×224, детерминизм повторного запуска), `?fidelity=1`, переключение `setMode` remake↔fidelity, недоступность fidelity без ассетов ядра (режим остаётся remake).
- `tests/boundaries.test.ts` (12.4): модули Runtime без Node-builtins/DOM, отсутствие
  `m68k-emulator`/`M68kState` в `native-core-session`, тонкие реэкспорты Extractor,
  подключение `main.ts` и контракт `native`/`romImage`.

## Ограничения 12.4

- HLE-такты/тайминги VDP/HV и sample-based YM2612/SN76489/DAC приближённые; звук точной
  копии слышен через `ScriptProcessorNode` (AudioWorklet-клиент 12.2 в `main.ts` не
  подключён; `blob:` в CSP разрешён для ремейк-AudioEngine, но вопрос подключения
  ворклета к точной копии остаётся открытым).
- Динамический fallback (`M68kState`) в браузере не исполняется: нестатические случаи
  (`out-of-range`/`indirect-bounds`/`unsupported-opcode`/`address-error`) останавливают
  сессию с причиной; полный паритет с эмулятором/оракулом для таких ROM — вне 12.4.
- Локальный Dune в Node headless с 12.5 держит ~146–159 fps на батч-исполнении (`runNativeHeadless`/`corpus --browser`), см. `knowledge/runtime-performance.md`; браузерный профайлинг (Canvas/WebAudio) не входит в замеры.
- Точность совпадения кадров Dune с оракулом в браузере не проверялась в 12.4 (эталонная
  сверка остаётся в `oracle`/`equivalence`, dev-only).
- `program.linked.rom` — локальный производный ROM-образ в Base Pack/сборке; в git и
  публичные артефакты не коммитится, публикация — semantic-remake или сборка из своего ROM.

## Этап 12.6: Dune T4 и изоляция звука режимов

- `indirect-bounds` закрыт указателями на функции в `m68k-linked-program`; `recompile --link`
  компилирует Dune в 789 функций (32054 инструкции). `NativeCoreSession`/`runM68kHle` на региональной сетке:
  точные такты GPGX (bus-refresh, динамические такты EA/ветвей/сдвигов/MUL/DIV, VBlank-first
  фаза, старт CPU в кадре 0, DMA-столы), RGB565-палитра, геометрия кадра с лагом 1 кадр.
- Локальная сверка Dune 420 кадров: VDP-дайджесты 0 расхождений (первое визуальное изменение —
  кадр 113, как у оракула), RAM 0 отличий, PCM 309098 vs 309097 stereo-кадров, boot-блип и
  старт музыки (кадр 365) совпадают по огибающей; fallback не используется.
- `main.ts`: при входе в `fidelity` музыка ремейка ставится на паузу (`remakeMusicPausedByMode`),
  SFX останавливаются, PCM точной копии возобновляется; при возврате в `remake` очередь
  `NativeAudioQueue` очищается, музыка возобновляется. `__remakeDebug.getAudioState()`
  отражает паузу; тест `tests/native-mode.test.ts` проверяет цикл fidelity↔remake.
- Ограничения: звук HLE — детерминированная sample-based модель (не побитово идентична
  оракулу; см. допуски `knowledge/m68k-equivalence.md`); `M68kState`/`emulator` сохраняет
  приближённые такты; `AudioEngine` ремейка использует HLE-тракт, но музыкальная аранжировка
  зависит от SoundBank, а не от оригинального Z80-драйвера.
