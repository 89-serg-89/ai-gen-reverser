# HLE-устройства Genesis и исполнитель рекомпилированного ядра (Этап 11.3–11.4)

Модули `services/extractor/src/core/`:

- `hle-genesis.ts` — детерминированная HLE-модель Sega Genesis для рекомпилированного ядра: адресное пространство 68k, VDP/звук/контроллеры, контроллер прерываний (`HleInterruptController`), цикловые таймеры (`HleTimerController`) и покадровая синхронизация (`GenesisHleSystem`).
- `m68k-hle-runtime.ts` — исполнение TS/WASM-ядра из `m68k-linked-core`/`m68k-ir` поверх HLE-системы: доставка прерываний по маске SR, `STOP` с пробуждением, границы кадров/ввод, лимиты и детерминированный результат прогона (`runM68kHle`); с 11.4 — векторные исключения (`exceptionMode: "vector"`), запасная динамическая интерпретация (`fallback`), снимки RAM (`captureRamFrames`) и аудио-отпечаток (`audio`). Подробности 11.4 — `knowledge/m68k-equivalence.md`.

Модули браузерно-безопасны (без Node-builtins), такты CPU приближённые — как у `M68kState`/`runM68kEmulator`.

## CLI

```bash
node dist/index.js recompile <rom-path> --link --run <frames> [--region ntsc|pal] [--vector] [--no-fallback]
```

- `--run <frames>` (1..600) только с `--link`: после компиляции `linked-core` загружает его WASM-модуль и исполняет на HLE-системе, печатает `HLE run: ...` / `HLE state: ...` / `HLE fallback: ...` и предупреждения; файлы прогона не пишутся (артефакты ядра пишутся как обычно в `workspace/extracted/<slug>/core/`). Лимит шагов CLI — эвристика `min(20_000_000, max(100_000, frames * 250_000))`, поэтому на медленном коде возможен честный `stop=step-limit`.
- `--region ntsc|pal` только с `--run` (по умолчанию `ntsc`).
- `--vector` (только с `--run`) — векторная доставка исключений CPU вместо halt по умолчанию; `--no-fallback` (только с `--run`) — отключить запасную динамическую интерпретацию.
- API: `runM68kHle(rom, core, options)`; адаптеры `createM68kHleCoreFromModule` (TS-модуль) и `createM68kHleCoreFromWasm` (`loadM68kWasmModule`); опции 11.4: `exceptionMode`, `fallback`, `ramCodeRanges`, `captureRamFrames`, `maxExceptionRecords`.

## Адресное пространство и HLE-устройства

- `0x000000..0x3FFFFF` — ROM (read-only; записи игнорируются и считаются в `romWrites`). По умолчанию ROM зеркалируется по окну 4 МБ (`romMirror: true`): для степени двойки — маска по размеру, иначе `address % rom.length`; `romMirror: false` отключает зеркала.
- `0xE00000..0xFFFFFF` — 64KB work RAM (`0xFF0000..0xFFFFFF`), по умолчанию с зеркалами на весь диапазон (`workRamMirror: true`, смещение `address & 0xFFFF`); `workRamMirror: false` оставляет только `0xFF0000..0xFFFFFF`.
- `0xC00000..0xC0001F` — порты VDP (`GenesisVdp` из `vdp.ts`): data/control/status/HV, зеркала по `address & 0x0F`; DMA читает шину через `dmaRead16` (ROM/RAM). Чтение status (`0xC00004`/зеркала) очищает источник `vdp` в контроллере прерываний.
- `0xA00000..0xA01FFF` (Z80 RAM), `0xA04000..0xA04003` (YM2612), `0xA06000..0xA06001` (банк Z80), `0xA11100/0xA11101` (bus request), `0xA11200/0xA11201` (Z80 reset), `0xC00011`-зеркала PSG — через `GenesisSound` (Z80 RAM/банки/handshake и sample-based YM2612/SN76489/DAC).
- `0xA10003`/`0xA10005`/`0xA10007` — данные контроллеров 1..3, `0xA10009`/`0xA1000B`/`0xA1000D` — управление (TH). Числовой `inputFrames` задаёт сырой байт (прежнее поведение); `{ inputMask, type? }` включает `GenesisControllerPad` (3/6 кнопок, TH-протокол, `controllerPads`) — см. `knowledge/input-regions-saves.md`.
- `0x200000..0x3FFFFF` — SRAM картриджа при заголовке `"RA"` (`GenesisSram`, приоритетнее ROM-зеркала; `summary().sram`); диапазон и снимки — `knowledge/input-regions-saves.md`.
- Остальные адреса — логируемый I/O: чтение 0, запись игнорируется; счётчики `ioReads`/`ioWrites` агрегируются по `address:size`.
- `writeInitial(address, value, size)` пишет только в RAM (для начальной памяти/сентинела) без изменения I/O-счётчиков.

## Прерывания

`HleInterruptController` хранит ожидающие запросы по источникам (`source -> level`, для одного источника сохраняется максимальный уровень):

- `request(source, level, cycle)` — уровень 1..7; `clear(source)`; `pending()` — по убыванию уровня, при равенстве по порядку поступления; `pendingLevel()` — высший.
- `acceptedLevel(sr)` — высший уровень `> маски SR` (`(sr >> 8) & 7`) либо level 7 (немаскируемый); иначе 0.
- `acknowledge(level)` — снимает самый ранний запрос этого уровня, возвращает источник; `stats()` — `requests`/`accepted`/`cleared`/`pending`/`highestPendingLevel`/`byLevel`.

Связка с устройствами в `GenesisHleSystem`:

- `tick(delta)` продвигает VDP (`vdp.advance(delta)`), звук (`sound.advance(delta)`) и таймеры. VDP IRQ (`6` VBlank / `4` HBlank) заявляется источником `vdp` и дублируется в Z80 INT (`sound.notifyVdpIrq`).
- `acknowledgeInterrupt(level)` снимает запрос; для источника `vdp` вызывается `vdp.acknowledgeInterrupt(level)` и следующий ожидающий уровень VDP (например HBlank после VBlank) снова заявляется.
- Чтение VDP status очищает запрос `vdp` (как очищаются pending-флаги VDP).
- `hasPossibleInterrupt(sr)` проверяет, есть ли включённый и приемлемый по маске источник: запрос, VInt (`reg1 & 0x20`, level 6), HInt (`reg0 & 0x10`, level 4) или активный таймер с приемлемым уровнем.

## Таймеры

`HleTimerController` — детерминированные цикловые таймеры (`schedule({ id, periodCycles, level, delayCycles?, periodic?, source? })`, `cancel`, `advance(delta, onFire)`, `nextEventIn`, `list`, `stats`). Внутри одного `advance` срабатывания выдаются хронологически (при равенстве — по порядку регистрации), поддерживаются one-shot и periodic; `source` по умолчанию `timer:<id>`. В `GenesisHleSystem` событие таймера заявляет IRQ в контроллер с абсолютным тактом срабатывания; таймеры можно передать в `runM68kHle({ timers })` или запланировать через `machine.scheduleTimer`. Автоматические VBlank/HBlank остаются событиями VDP (не дублируются таймерами).

## Покадровая синхронизация

- `cyclesPerFrame` (по умолчанию `cyclesPerFrameForRegion(region)`: 128006 NTSC / 152923 PAL — точная сетка GPGX; можно задать явно); `frame` увеличивается на границах `k * cyclesPerFrame`, `cyclesUntilNextFrame()` даёт остаток. На границе кадра применяется `inputFrames[frame]` (контроллеры 1..3, см. выше). `reset()` очищает RAM/VDP/звук/контроллеры/IRQ/таймеры/счётчики (SRAM сохраняется) и заново применяет `inputFrames[0]`.
- При пересечении активной высоты VDP (`line >= activeHeight`) снимается кадр `captureVdpFrames` (`vdpFrames[]`: `frame/width/height/rgbaBase64/displayEnabled/shadowHighlight/h40/spriteOverflow/spriteCollision`).
- `summary()` — регион, такты/кадр, счётчики I/O, состояние прерываний/таймеров, сводки VDP/звука, предупреждения звука.

## Исполнитель `runM68kHle`

- Начальное состояние: `PC` из вектора `0x4` (или `entryPoint`), `SSP` из вектора `0` (если в work RAM, иначе `0x00FFFFFC`), `SR=0x2700`, `D/A=0`; `initialRegisters`/`initialMemory`/`sentinelReturn` поддерживаются. `maxFrames`/`maxSteps`/`maxCycles` ограничивают прогон (`stopReason`: `frame-limit`/`step-limit`/`cycle-limit`).
- Каждая инструкция исполняется отдельным вызовом `core.run(memory, state, { maxSteps: state.steps + 1 })`, после чего на `delta` тактов продвигается HLE-система — прерывания, VDP H/V-счётчики, таймеры и звук синхронизированы на границе каждой инструкции.
- Перед инструкцией принимается высший допустимый запрос (`acceptedLevel(sr)`): снимается запрос/подтверждается источник, при необходимости переключается банк стека (user → SSP), на стек кладётся 6-байтный кадр (SR, PC), выставляются S=1/маска уровня, PC берётся из автовектора `24 + level`, начисляются 44 такта и запись в `interrupts[]` (`step/frame/cycle/level/vector/fromPc/fromSr`, лимит `maxInterruptRecords`).
- `STOP`: ядро возвращает halt `stop`; рантайм ждёт ближайшее событие (граница кадра, таймер, строка VDP), пока не появится принимаемое прерывание, затем доставляет его. Если `hasPossibleInterrupt(sr)` ложно (маска блокирует все включённые источники), прогон завершается `stopReason: "stop"`, `halted: true`.
- Генераторы ядра (`m68k-ts-backend.ts`/`m68k-wasm-backend.ts`) при записи SR (`MOVE to SR`, `ORI/ANDI/EORI to SR`, `RTE`, `STOP`) переключают банки SSP/USP (`state.ssp`/`state.usp`), чтобы кадр прерывания/RTE работали и из user-режима.
- Результат: `entryPoint/steps/cycles/frames/halted/stopReason/stopAddress`, `registers` (`pc/sr/usp/ssp/d/a/flags`, `usp`/`ssp` нормализованы по активному режиму SR), `interrupts[]`, `vdpFrames[]`, `machine` (сводка HLE-системы), `warnings`. `stopAddress` для halt/exception/`returned` — адрес остановившей/сфолтившей инструкции, для лимитов/`stop` — текущий PC.
- `initialRegisters.sr` с переключением S и `ssp`/`usp` при инициализации переключает активный `a7`; `maxInterruptRecords` усекает `interrupts[]` с `interruptsTruncated` и предупреждением.
- Линкер (`m68k-linked-program.ts`) считает инструкцию после `STOP` достижимой (возврат по `RTE` из обработчика), поэтому цикл `STOP; BRA` линкуется целиком.

## Исключения и fallback (11.4)

- `exceptionMode: "halt"` (по умолчанию) останавливает прогон на `trap`/`illegal`/`line-a`/`line-f`/`division-by-zero`. `exceptionMode: "vector"` доставляет 6-байтный кадр (SR + PC) по таблице векторов: `TRAP #n` → `32+n`, `TRAPV` → 7, `CHK` → 6, `ILLEGAL` → 4, `LINE-A` → 10, `LINE-F` → 11, деление на 0 → 5 (+30 тактов к 4 halt-тактам бэкендов = 34); trace (`SR.T`) после не-halt инструкции → 9 (34 такта на шаг, как у `M68kState`); из user-режима стек переключается на SSP, маска прерываний SR сохраняется. Журнал `exceptions[]` (`maxExceptionRecords`, по умолчанию 1000) и `exceptionsTruncated`.
- `fallback` (по умолчанию true): при `out-of-range`/`indirect-bounds`/`unsupported-opcode` (и записи в диапазоны `ramCodeRanges`) состояние откатывается к началу инструкции и исполняется полным `M68kState` (`m68k-emulator.ts`) на той же HLE-шине; после включения fallback RAM-адреса (`0xE00000..0xFFFFFF`) исполняются динамически, ROM-адреса снова пробуют скомпилированное ядро. Результат содержит `fallback: { enabled, used, instructions, reasons[], triggers, addresses[], ranges[], selfModifiedRam }` и автоматические предупреждения; `fallback: false` возвращает halt-поведение. `ramCodeRanges` — RAM-функции связанного ядра (проверяются и зеркала `0xE00000..`).
- `captureRamFrames`: для каждого кадра оракула `f` снимается `ramSnapshots[] = { frame: f, hleFrame, size: 65536, sha256, base64 }`, когда `machine.frame >= f + 1`.
- `captureAudio: true` добавляет `audio: { sampleRate, channels: 2, frames, bytes, sha256 }` (little-endian Int16LE stereo PCM синтезатора).
- Линкер после `TRAP`/`ILLEGAL`/`LINE-A`/`LINE-F` продолжает обход по fallthrough (как после `STOP`); авто-векторы `TRAP #n` > 31 подключаются через `extraEntryPoints` либо исполняются fallback'ом.

## Ограничения 11.4

- Векторная доставка compiled-ядра покрывает `TRAP/TRAPV/CHK/ILLEGAL/LINE-A/F/DIV0` и `trace`; `address-error` compiled-ядра всегда останавливает прогон (fallback его не перехватывает), привилегии compiled-ядро не проверяет; динамический `M68kState` (если fallback уже включён другим триггером) реализует `address-error` (14-байтный кадр) и trace полностью.
- HLE-таймеры — универсальные цикловые источники; отдельные YM2612 Timer A/B остаются внутренней sample-based моделью `GenesisSound` и не поднимают линию IRQ 68k (на железе они идут в Z80).
- Такты инструкций, H/V-тайминги VDP и sample-based звук приближённые; нет растровых эффектов на субстрочной точности, PCM-захват только при `captureAudio`.
- С 12.4 `z80.ts`/`genesis-sound.ts`/`hle-genesis.ts` принадлежат браузерному Runtime (`packages/runtime/src/core/`), Extractor оставляет тонкие реэкспорты; браузерная `NativeCoreSession` использует их для точной копии без динамического fallback (`M68kState` остаётся в Extractor) — `knowledge/native-scenes.md`.
- Контроллеры: сырые байты и структурированные `{ inputMask, type? }` (3/6-кнопочный TH-протокол, без 172-тактовых задержек TH); SRAM, регионы, save state `remake-save-state` и reset — `knowledge/input-regions-saves.md`.
- Запасная интерпретация отслеживает самомодификацию RAM-кода только при переданных `ramCodeRanges`; нулевое первое слово RAM-кода и неподдерживаемые кодировки не декодируются статически, но исполняются динамически.
- Дифференциальная эквивалентность (`equivalence`), формат отчёта и ограничения — `knowledge/m68k-equivalence.md`.
- Артефакт «точное ядро» (`exact-core` v1) в Base Pack и карта реализаций диспетчера реализованы в 11.5 — см. `knowledge/exact-core-base-pack.md`.

## Этап 12.6: точные тайминги GPGX в HLE

- Региональная сетка: 3420 MCLK/строка, 68k = MCLK/7; границы строк `ceil(line*3420/7)`;
  NTSC 128006 / PAL 152923 тактов/кадр. Фаза VDP по умолчанию `vblank-first`
  (`vdpFrameStart: "vblank"`): VBlank-строки идут первыми, VINT на такте 110 (H32) / 113 (H40),
  активные строки — в конце кадра; при явном `cyclesPerFrame` без опции — прежняя `active`-фаза.
- Геометрия кадра как в GPGX отстаёт на кадр (`completedOutputWidth/Height`): кадр 0 —
  256×192 до первой записи регистров режима, далее активный размер; захват HLE рендерит
  `rgb565`-палитру (как GPGX/libretro).
- `runM68kHle`/`NativeCoreSession`: старт CPU в кадре 0 на `GENESIS_*_RESET_CYCLES` (сдвиг
  `gen_reset` + 40 тактов), порог bus-refresh `GENESIS_*_RESET_REFRESH_CYCLES`; в кадре 0
  VINT не выдаётся. Скомпилированные ядра содержат `refreshCycles` (глобал #25 WASM) и
  задержку bus-refresh +2 такта при `cycles >= refreshCycles` (значение после инструкции;
  новый дедлайн `cycles + 128`).
- Прерывание: `hleInterruptCycles(cycles) = 50..59` (GPGX-зависимость от `cycles % 10`), а не
  константа 44; повторная синхронизация машины в HLE-цикле использует `syncMachineTo(cycles)`,
  чтобы не удваивать refresh-тик.
- DMA 68k→VDP блокирует CPU на `takeCpuStallCycles()`; Fill/Copy идут по строкам
  (166/204 единиц в blanking, 16/18 в active; copy и 68k→VRAM сдвигают `>>1`), статусный бит 1
  занят во время DMA. Это устраняет ~кадровое отставание загрузки Dune (VRAM fill 64 КБ).
- Проверено на Dune: 420 кадров VDP-дайджестов совпадают с оракулом (0 расхождений),
  RAM-снимки 0 отличий байт, музыка стартует на кадре 365 (как у оракула), `indirect-bounds`
  больше не возникает (789 скомпилированных функций, fallback не используется).
