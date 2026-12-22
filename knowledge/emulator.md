# M68k-эмулятор для валидации гипотез (Этап 6.3)

Встроенный детерминированный эмулятор подмножества Motorola 68000 (`services/extractor/src/core/m68k-emulator.ts`,
инструмент `EmulatorStateTool` / `emulate_m68k`, CLI `emulate`). Он нужен не для запуска игры, а для
быстрой проверки гипотез агента о конкретной функции: как меняется состояние процессора, какие адреса
читает и пишет код, какие порты видеочипа и контроллера он трогает, куда ведут ветви.

## Запуск

CLI:

```bash
node dist/index.js emulate <rom-path> [address] [maxSteps] [output-path]
# пример: выполнить 200 инструкций с 0x4000 и сохранить состояние в JSON
node dist/index.js emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200 extracted/dune/logic/emulator_state.json
```

Инструмент `emulate_m68k` (LLM-агент `LogicAnalyzerAgent`, CLI):

- `romPath` — ROM внутри `workspace/` (обязателен);
- `address` — адрес старта (`0x...` или число); по умолчанию reset PC из вектора `0x4` ROM;
- `maxSteps` — максимум инструкций, `1..100000` (по умолчанию `1000`);
- `maxCycles` — максимум приблизительных тактов, `1..10000000` (опционально);
- `traceLimit` — сколько последних инструкций вернуть в `trace`, `0..200` (по умолчанию `20`);
- `maxRecordedWrites` — лимит записей RAM в результате, `0..1000` (по умолчанию `100`);
- `registers` — начальные `d0..d7`, `a0..a7`, `sr`, `usp` (числа или hex-строки), переопределяют векторы ROM;
- `initialMemory` — начальные записи `[{ address, value, size? }]` (`size`: `1|2|4`, по умолчанию `4`);
- Этап 7.5: `maxFrames` + `cyclesPerFrame` (по умолчанию 127856 тактов/кадр) — покадровый режим, останов `frame-limit`;
- `inputFrames` — инъекция состояния контроллеров по кадрам `[{ controller1?, controller2?, controller3? }]`
  (байт данных портов `0xA10003`/`0xA10005`/`0xA10007`); `frameCounter { address, size? }` — запись номера кадра в RAM;
- `snapshots` — снимки 64KB RAM `[{ atStep?, atFrame?, label? }]` → `snapshots[].ramBase64`;
- `entryPoints` — адреса/`{ address, name? }` для трассировки попаданий → `entryHits`;
- `memoryTrace { addresses?, includeReads?, includeWrites?, maxRecords? }` — трассировка чтений/записей памяти CPU;
- `outputPath` — сохранить полный JSON-результат только внутри `workspace/extracted/`.

В LLM-discovery (`LogicAnalyzerAgent`) `outputPath` запрещён — эмулятор используется только для проверки.

## Адресное пространство и семантика

- `0x000000..romSize-1` — ROM (read-only; записи гостя игнорируются и считаются в `romWrites`);
- `0xFF0000..0xFFFFFF` — work RAM 64 KB (инициализируется нулями, туда же кладётся стек);
- остальные адреса (видеочип `0xC00000+`, Z80 `0xA00000+`, контроллеры `0xA10000+`) — логируемое I/O:
  чтение портов контроллеров `0xA10003`/`0xA10005`/`0xA10007` возвращает инъецированный байт состояния
  (`inputFrames`, по умолчанию `0`); прочие чтения возвращают `0` и попадают в `ioReads`, запись игнорируется
  и попадает в `ioWrites` (агрегированно: `address`, `size`, `count`);
- начальные `PC`/`SSP` берутся из векторов ROM (`0x4`/`0x0`); если `SSP` не указывает в RAM,
  используется `0x00FFFFFC`;
- `initialMemory` пишется «тихо» (только в RAM; ROM/I/O игнорируются) и не попадает в `ioWrites`,
  `romWrites`, `memoryWrites`/`memoryWriteCount` и `warnings`;
- перед запуском на стек кладётся сентинел-адрес `0` (`SP -= 4; write32(SP, 0)`), поэтому `RTS`
  на верхнем уровне завершает эмуляцию со статусом `returned` (отключается опцией ядра `sentinelReturn: false`);
  служебная запись сентинела также не попадает в `memoryWrites`;
- `SR` стартует как `0x2700`; флаги `C/V/Z/N/X` — младшие биты SR. Для поддерживаемых инструкций
  флаги моделируются по 68000: у `ASL` выставляется `V` при смене знакового бита, у `LSL/LSR/ASR/ROX/RO`
  `V=0`, при сдвиге с `count=0` (например, из регистра) `C=V=0`, `N/Z` обновляются по операнду,
  `X` не меняется; записи в память, не выровненные на размер (word/long по нечётному адресу),
  и нечётный `PC` останавливают эмуляцию с `address-error`; недопустимые кодировки (`MOVEA.B`,
  `JSR/JMP (An)+/-(An)`, неверные режимы `Scc`/`ADDX`/`ABCD`) дают `unsupported-opcode`.

## Результат

- `stopReason`: `returned` (RTS на сентинел), `stop` (STOP), `trap` (TRAP/TRAPV), `illegal`,
  `line-a`, `line-f`, `unsupported-opcode`, `division-by-zero`, `address-error` (нечётный/несмапленный PC),
  `step-limit`, `cycle-limit`, `frame-limit`. `halted = true` для всех причин, кроме трёх лимитов;
- `steps`, `cycles` (приблизительная детерминированная оценка, не аппаратная точность), `frames`;
- `registers`: `pc`, `sr`, `sp`, `usp`, `d[0..7]`, `a[0..7]`, `flags`;
- `ioReads`, `ioWrites`, `romWrites`;
- `memoryWriteCount`, `memoryWrites` (последние записи в RAM с `step`, адресом, размером, значением),
  `memoryWritesTruncated`;
- `trace` — последние `traceLimit` инструкций (`step`, `address`, `opcode`, `instruction`, `cycles`);
- Этап 7.5: `snapshots` (`label?`, `step`, `frame`, `pc`, `ramBase64`), `entryHits` (`step`, `frame`, адрес/имя),
  `memoryTrace` (`step`, `frame`, `kind`, `address`, `size`, `value`) и `memoryTraceTruncated`;
- `warnings`.

## Поддерживаемые инструкции (подмножество 68000)

- Пересылки: `MOVE`, `MOVEA`, `MOVEQ`, `MOVEM` (`.W`/`.L`, включая `-(An)`), `MOVEP`, `LEA`, `PEA`,
  `LINK`, `UNLK`, `MOVE USP`, `EXG`, `SWAP`, `EXT`.
- Арифметика: `ADD`, `ADDA`, `ADDI`, `ADDQ`, `ADDX`, `SUB`, `SUBA`, `SUBI`, `SUBQ`, `SUBX`,
  `CMP`, `CMPA`, `CMPI`, `CMPM`, `NEG`, `NEGX`, `CLR`, `NOT`, `TST`, `TAS`, `MULU`, `MULS`,
  `DIVU`, `DIVS` (деление на 0 — останов `division-by-zero`), `ABCD`, `SBCD`, `NBCD`.
- Логика: `AND`, `ANDI`, `OR`, `ORI`, `EOR`, `EORI`, `ANDI/ORI/EORI to CCR/SR`,
  `BTST`, `BCHG`, `BCLR`, `BSET` (динамические и статические).
- Сдвиги/вращения: `ASL/ASR/LSL/LSR/ROXL/ROXR/ROL/ROR` (регистр и память).
- Ветви/управление: `BRA`, `BSR`, `Bcc` (`.S`/`.W`), `DBcc`, `Scc`, `JMP`, `JSR`, `RTS`, `RTE`,
  `RTR`, `NOP`, `STOP`, `RESET`, `TRAP`, `TRAPV`, `ILLEGAL`.
- Все режимы эффективных адресов 68000: `Dn`, `An`, `(An)`, `(An)+`, `-(An)`, `(d16,An)`,
  `(d8,An,Xn)`, `(xxx).W`, `(xxx).L`, `(d16,PC)`, `(d8,PC,Xn)`, `#imm`.

## Ограничения

- Нет видеочипа/Z80/YM2612: I/O-чтения (кроме контроллеров из `inputFrames`) возвращают `0`, запись в I/O
  только логируется. Гипотезы, зависящие от реального ответа статуса видеочипа, эмулятор не подтвердит
  (видно лишь факт обращения и адрес/размер); контроллеры моделируются через `inputFrames`.
- Нет исключений/прерываний и привилегированного режима: `TRAP`, `ILLEGAL`, `LINE-A/F` завершают
  эмуляцию, а не прыгают в обработчик.
- Нет инструкций 68020+ (полный формат extension word, scaled index и т.п.), FPU/MMU, `CHK`, `MOVE CCR`-исключений.
- Такты приблизительные (нужны только для `maxCycles`), не для точных таймингов VBlank/циклов.
- Нет начального копирования ROM→RAM, инициализации переменных и Z80-драйвера: если функция зависит
  от предварительно заполненной RAM, задайте значения через `initialMemory`/`registers`.
- Производительность рассчитана на тысячи инструкций; для длинных циклов ставьте разумный `maxSteps`
  и анализируйте trace/регистры.

## Типовые сценарии проверки гипотез

1. **Что возвращает функция**: запустить с `address` функции и небольшим `maxSteps` (например, 200);
   посмотреть `registers.d0`, `flags`, `stopReason: returned`.
2. **Какие порты читает/пишет функция**: запустить с `maxSteps` до `returned`/`step-limit`; проверить
   `ioReads`/`ioWrites` (например, `0x00C00004` статус/данные видеочипа, `0x00A10003` контроллер 1).
3. **Какие переменные в RAM меняются**: сравнить `memoryWrites` (адрес, размер, значение) и
   `memoryWriteCount`; при необходимости ограничить `maxRecordedWrites`.
4. **Проверка ветви/цикла**: задать начальные значения (`registers: { d0: "0x5" }`), выполнить N шагов,
   посмотреть `trace` и итоговое состояние; для циклов с `DBcc` — `maxSteps` чуть больше числа итераций ×
   длины тела цикла.
5. **Ветка с внешними данными**: заранее положить нужные байты в RAM через `initialMemory`
   (например, структуру юнита по `0x00FF1000`) и посмотреть, как функция меняет её поля.

## Этап 9.2: полный MC68000 (режим `vector`)

По умолчанию `M68kState`/`runM68kEmulator` работают в прежнем `exceptionMode: "halt"`: `TRAP`,
`TRAPV`, `ILLEGAL`, `LINE-A/F`, деление на 0 и ошибки адреса останавливают прогон с `stopReason`.
Для полноценного CPU включите `exceptionMode: "vector"` (в `M68kState`/`runM68kEmulator`, а также в
`EmulatorStateTool`/`emulate_m68k`). В этом режиме:

- **Архитектура MC68000:** полный набор инструкций (включая `CHK.W`, `BTST` с immediate, `ADDX/SUBX`,
  `ABCD/SBCD/NBCD`, `MOVEM`, `LINK/UNLK`, все сдвиги/вращения, `MUL/DIV`, `TAS`, `TRAP/TRAPV`),
  32-битные вычисления эффективных адресов в An/PC (шина маскирует адрес до 24 бит), биты SR:
  CCR (0x1f), маска (0x0700), S (0x2000), T (0x8000); запись SR маскирует `0xA71F`.
- **Банки стека:** `a[7]` — всегда активный SP; при S=1 это SSP, при S=0 — USP. `state.ssp`/`state.usp`
  хранят неактивный/сохранённый банк; `writeSr()`/`RTE` переключают их. `reset()` читает SSP/PC из
  векторов 0/4 и ставит S=1, T=0, маску 7.
- **Исключения:** `ILLEGAL` (4), `LINE-A` (10), `LINE-F` (11), `PRIVILEGE` (8), `TRACE` (9), `TRAP #n`
  (32+n), `TRAPV` (7), `CHK` (6), `DIV0` (5) раскладывают 6-байтный кадр (SR, PC) на SSP, переводят
  CPU в supervisor и переходят по вектору `vector*4`. `ILLEGAL/LINE-A/F/privilege` кладут в кадр адрес
  инструкции, `TRAP/TRAPV/CHK/DIV0/trace` — следующую инструкцию. `T` снимается при входе в
  обработчик; после инструкции с T=1 (включая `RTE`, восстанавливающий T) возникает trace.
- **Address error:** нечётный PC выборки или нечётный word/long доступ дают 14-байтный кадр
  (PC, SR, IR, fault address, SSW; SSW — на вершине) и вектор 3. Ошибка при раскладке кадра
  (двойная ошибка) поднимает `fatalHalt = "address-error"` и останавливает CPU (`halt`).
- **Прерывания:** `setInterrupt(level 1..7)` защёлкивает линию; перед следующей инструкцией уровень
  `> маски` (или 7) принимается: маска обновляется, pending сбрасывается, 6-байтный кадр, автовектор
  `24+level`, `cycles += 44`. `runM68kEmulator` принимает `interrupts: [{ level, atStep? | atFrame? }]`.
- **STOP:** в vector-режиме переводит CPU в `stopped` (инструкции не исполняются до приемлемого
  прерывания; `step()` возвращает строку `stopped (waiting for interrupt)`). `runM68kEmulator`
  завершает прогон `stopReason: "stop"`, только если в `options.interrupts` не осталось будущих
  запросов; иначе шаги простоя идут до `atStep`/`atFrame` и запланированное прерывание будит CPU.
  `RTE/STOP` доступны только supervisor; `RESET` — привилегированная no-op для CPU (внешние
  устройства не сбрасываются).
- **Привилегии:** в user-режиме запрещены `MOVE to SR`, `ORI/ANDI/EORI to SR`, `RESET`, `STOP`, `RTE`,
  `MOVE USP`; `RTR` не привилегирован, `MOVE from SR` на MC68000 **разрешён** user-режиму. Нарушение
  даёт вектор 8.
- **Результат:** `EmulatorResult`/`formatted` дополнены `registers.ssp` и `exceptions[]`
  (`step`, `vector`, `kind`, `pc`, `sr`, `level?`). `runM68kEmulator` останавливается на `stop`/`returned`/
  лимитах как раньше; в `vector`-режиме `halted=true` только для `returned`/`stop`/двойной ошибки.

**Стандартный набор.** `tests/m68k-standard-suite.test.ts` прогоняет SingleStepTests/m68000 v1
(MIT, MAME-генерация) через `tests/helpers/m68000-suite.ts`, если векторы скачаны:
`npm run fetch:m68000-tests` (пин коммита `64b2531…`, gitignored `workspace/test-suites/m68000/v1`,
альтернатива `M68000_SUITE_PATH`). Загрузчик берёт зеркала по очереди (`raw.githubusercontent.com` →
`cdn.jsdelivr.net` → `github.com`; свой список — `M68000_SUITE_BASE_URL`), на каждое зеркало до 3 попыток
с таймаутом 60 с, пишет атомарно (tmp+rename) и проверяет структуру `.json.bin` до и после скачивания —
битый/частичный файл перекачивается. Без векторов тест скипается. Векторы, где сама инструкция вызывает
address error из-за случайного нечётного EA, пропускаются (14-байтный кадр/SSW проверяются
синтетикой в `tests/m68k-cpu-full.test.ts`); `STOP` в наборе оставляет PC без +4-префетча.
Локальный прогон 127 файлов — без расхождений по регистрам/RAM/SR/PC (кроме пропущенных address-error).
Циклы в наборе не проверяются: такты нашего CPU по-прежнему приближённые.

**Ограничения.** Только MC68000 (нет 68010/68020: `CHK.L`, масштабирование индекса и full extension,
VBR, format-кадры, MMU/FPU); внешний bus error не моделируется; VDP/Z80/YM — этапы 9.3+;
SSW/PC address-error кадра — собственная детерминированная модель, а не побитовая копия MAME.

## Связанные модули

- `services/extractor/src/core/m68k-emulator.ts` — ядро эмулятора (`runM68kEmulator`, `GenesisMemory`, `M68kState`, типы результата);
- `tests/m68k-cpu-full.test.ts`, `tests/m68k-standard-suite.test.ts`, `tests/helpers/m68000-suite.ts` — тесты 9.2;
- `scripts/fetch-m68000-vectors.mjs` — загрузка стандартных векторов SingleStepTests/m68000;
- `services/extractor/src/tools/emulator-state-tool.ts` — инструмент `EmulatorStateTool` (`emulate_m68k`) с валидацией и
  записью JSON в `workspace/extracted/`;
- `services/extractor/src/core/m68k.ts` — детерминированный перевод M68k→TS (Этап 5.1);
- `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md` — соглашения по логике и шаблонам.
