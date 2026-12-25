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
- Этап 7.5/12.3/12.6: `maxFrames` + `cyclesPerFrame` (по умолчанию `cyclesPerFrameForRegion(vdpRegion)`: 128006 NTSC / 152923 PAL — точная сетка GPGX) — покадровый режим, останов `frame-limit`;
- `inputFrames` — инъекция состояния контроллеров по кадрам `[{ controller1?, controller2?, controller3? }]`:
  число — сырой байт порта данных, объект `{ inputMask, type?: "3-button"|"6-button" }` —
  структурированный геймпад с TH-протоколом (`GenesisControllerPad`); регистры портов
  `0xA10003/05/07` (данные) и `0xA10009/0B/0D` (управление, TH); `frameCounter { address, size? }` — запись номера кадра в RAM;
- `snapshots` — снимки 64KB RAM `[{ atStep?, atFrame?, label? }]` → `snapshots[].ramBase64`;
- `entryPoints` — адреса/`{ address, name? }` для трассировки попаданий → `entryHits`;
- `memoryTrace { addresses?, includeReads?, includeWrites?, maxRecords? }` — трассировка чтений/записей памяти CPU;
- Этап 10.4: `soundTrace?: boolean | { maxRomReadAddresses? }` (1..1000000, по умолчанию 200000) —
  трассировка чтений ROM через банковое окно Z80 `0x8000-0xFFFF` (с банком/зеркалированием) и
  счётчиков обращений к Z80 RAM/банку/YM2612/PSG; результат `soundTrace` содержит
  `readAddresses`/`readCounts`, `romReadRanges[]` и сводные счётчики (`knowledge/sound-map.md`);
- `outputPath` — сохранить полный JSON-результат только внутри `workspace/extracted/`.

В LLM-discovery (`LogicAnalyzerAgent`) `outputPath` запрещён — эмулятор используется только для проверки.

## Адресное пространство и семантика

- `0x000000..romSize-1` — ROM (read-only; записи гостя игнорируются и считаются в `romWrites`);
- `0xFF0000..0xFFFFFF` — work RAM 64 KB (инициализируется нулями, туда же кладётся стек);
- `0x200000..0x3FFFFF` — SRAM картриджа, если заголовок ROM содержит `"RA"` (приоритетнее ROM-зеркала;
  см. `GenesisSram` и `knowledge/input-regions-saves.md`; `includeSramMemory: true` возвращает `sramMemory`);
- остальные адреса (видеочип `0xC00000+`, Z80 `0xA00000+`, контроллеры `0xA10000+`) — логируемое I/O:
  чтение портов данных контроллеров `0xA10003`/`0xA10005`/`0xA10007` возвращает инъецированный байт
  состояния либо чтение `GenesisControllerPad` (структурированный ввод); прочие чтения возвращают `0`
  и попадают в `ioReads`, запись игнорируется (кроме регистров управления/данных контроллеров)
  и попадает в `ioWrites` (агрегированно: `address`, `size`, `count`); `GenesisMemory.reset()`
  очищает RAM/VDP/звук/контроллеры/счётчики, сохраняя SRAM;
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
  запросов и не включены принимаемые (по маске SR) источники VDP (VInt `reg1 & 0x20` — уровень 6,
  HInt `reg0 & 0x10` — уровень 4); иначе шаги простоя идут до запланированного прерывания/кадрового
  лимита и будят CPU (в т.ч. по VBlank VDP в `vector`-режиме).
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
VBR, format-кадры, MMU/FPU); внешний bus error не моделируется; Z80/YM/PSG — этап 9.4 (VDP — этап 9.3 в
`vdp.ts`); SSW/PC address-error кадра — собственная детерминированная модель, а не побитовая копия MAME.

## Этап 9.3: VDP (регистры, память, DMA, H/V-счётчики, прерывания, растеризация)

`packages/runtime/src/core/vdp.ts` — браузерно-безопасный детерминированный Genesis VDP
(`GenesisVdp`, `renderVdpFrame`, `packCramWord`/`unpackCramWord`, `vdpColorToRgb`); с этапа 12.1
Extractor реэкспортирует его через `services/extractor/src/core/vdp.ts`. Подключён к
`GenesisMemory` (порты `0xC00000..0xC0001F`) и `runM68kEmulator`; снимки `vdp-state`,
Canvas-бэкенд, палитровые циклы и golden-сверка — `knowledge/vdp-renderer.md`.

**Порты и память.** Регистры 0..23 (`writeControl(0x8000|reg<<8|value)`); data-порт
(`0xC00000`) пишет/читает VRAM 64 КБ (big-endian слова, нечётный адрес меняет байты местами),
CRAM 64×9 бит (упаковка `BBB0GGG0RRR0` ↔ `BBBGGGRRR`) и VSRAM (40 слов, читаются с маской `0x7FF`);
автоинкремент `reg15`; control-порт (`0xC00004`) принимает 16-битные слова команды (регистр/адрес/код,
DMA-бит `0x20` при `reg1 & 0x10`), status-порт — статус, HV-счётчик (`0xC00008`) — `(V<<8)|H`.
Коды доступа: VRAM read/write (0x00/0x01), CRAM read/write (0x08/0x03), VSRAM read/write
(0x04/0x05), 8-битное чтение VRAM (0x0C). Как и в железе, второй слово-контроль включается только
в Mode 5 (`reg1 & 0x04`), регистры 24..31 зеркалируют 0..7.

**DMA.** `reg23[7:6]`: `00/01` — 68k→VRAM/CRAM/VSRAM (источник `((reg23 & 0x7F) << 17) |
((reg22:21) << 1)`, 128-КБ окно источника, длина `reg20:19` слов, 0 = 0x10000); `10` — VRAM/CRAM/VSRAM
fill (запускается следующей записью data-порта: для VRAM байт = старший байт слова, длина — число
итераций с шагом автоинкремента); `11` — VRAM copy (побайтово, источник `reg22:21`, шаг назначения —
автоинкремент). DMA выполняется синхронно при записи команды/данных, обновляет `reg21:22` и обнуляет
длину, статистика — `vdp.dma` (`transfers`, `fillOps`, `copyOps`, `wordsTransferred`).

**Тайминг, счётчики, прерывания.** Время идёт через `vdp.advance(deltaCycles)` из шага CPU
(общие границы кадров: NTSC 262 строки / PAL 313 строк, `cyclesPerFrame` по умолчанию
для региона — 128006 NTSC / 152923 PAL, границы строк `ceil(line*3420/7)`, см.
`knowledge/input-regions-saves.md`). Модель тактов `M68kState` в `m68k-emulator.ts` остаётся
приближённой (этап 12.6 перевёл на точные такты GPGX скомпилированные ядра/HLE); VDP-рендерер
Runtime поддерживает `frameStart: "vblank"` и асинхронный DMA, эмулятор использует VDP с
параметрами региона. H/V-счётчики и `vCounter` вычисляются из номера строки/такта внутри строки (с заворотом
V-счётчика NTSC/PAL и режимом V30 по `reg1 & 0x08`); H-счётчик/тайминг HBlank — приближённая линейная
модель (не такт-в-такт кремний). VBlank на строке 224/240: флаг `vblankPending` (бит 7 статуса),
активность VBlank (бит 3), при `reg1 & 0x20` — IRQ уровня 6; HBlank: счётчик `reg10` (каждые
`reg10+1` строк), при `reg0 & 0x10` — IRQ уровня 4. Чтение статуса очищает SOVR/SCOL и ожидающие
флаги; подтверждение принятого исключения (`vdp.acknowledgeInterrupt(level)`) снимает
VInt/HInt-флаг и возвращает следующий уровень. `runM68kEmulator` в `vector`-режиме сам выставляет
`state.setInterrupt(level)` и подтверждает прерывания VDP по доставленным исключениям.

**Спрайты.** SAT по `reg5 & 0x7F << 9` (8-байтные записи, связный список по link): Y/X — 9 бит
(-128), размеры 1..4×1..4 тайлов, column-major порядок тайлов, hflip/vflip на весь спрайт, палитра,
приоритет; лимиты 20 спрайтов/строку в H40 и 16 в H32, 80/64 записей, 320/256 пикселей/строку
(частичный спрайт на пределе рисуется целыми 8-пиксельными колонками); маска X=0 после спрайта с
X≠0 скрывает последующие; overflow/коллизия считаются и при построчном `advance`, и в
`renderFrame` (результат `spriteOverflow`/`spriteCollision`).

**Растеризация.** `renderFrame(frame?)` → `VdpRenderedFrame` (`width`/`height` 320/256×224/240, RGBA8):
display off — backdrop из `reg7`; плоскости A/B (размеры 32/64/128 из `reg16`, scroll H/V, per-line
HScroll с режимами `reg11 & 3` = 0/1/2/3: один/8-цикл/8-строчный/построчный, 2-cell VScroll
`reg11 & 4` по VSRAM), окно (split X/Y, полная строка/полоса, L-форма), left-column blanking
`reg0 & 0x20`, приоритеты (спрайт/Plane A/Window/Plane B/backdrop + бит 15), палитровые линии 0..3,
flips, shadow/highlight (`reg12 & 0x08`: затемнение/подсветка; в S/H учитывается priority-бит тайлов
плоскостей A/B, включая прозрачные пиксели; спец-цвета спрайтов палитры 3 — 14 подсветка, 15 тень;
цвет 14 обычных палитр не затемняется; лимит пикселей спрайтов 320/256 также выставляет overflow). Цвет — 4-битные уровни
normal/shadow/highlight (0..15: `2c`, `c`, `c+7`), перевод в RGB8 (`vdpColorToRgb`,
`round(level4*255/15)`); без `reg0 & 0x04` CRAM ограничивается 1 битом на канал
(маска `0x49`, как в оракуле GPGX); S/H merge-LUT и знак HScroll сверены с оракулом
(`knowledge/vdp-renderer.md`).

**Результат эмулятора.** `runM68kEmulator`/`EmulatorStateTool`/`emulate_m68k` получили
`vdpRegion: "ntsc" | "pal"` (по умолчанию `ntsc`), `captureVdpFrames` (номера завершённых кадров для
растеризации; в результате `vdpFrames[]` с RGBA в base64 и флагами), `includeVdpMemory` (base64
VRAM/CRAM/VSRAM в `vdpMemory`), а также всегда `vdp` — сводку (`VdpStateSummary`: регион, кадр/строка/
такты, H/V, размеры, статус, регистры, DMA, прерывания, флаги). CLI `render-vdp <rom> [frames]
[output-path] [--region ntsc|pal]` прогоняет ROM на N кадрах и сохраняет PNG кадр (только внутри
`workspace/extracted/`) с печатью сводки VDP.

**Проверка.** `tests/vdp.test.ts`: порты/регистры/VRAM/CRAM/VSRAM/автоинкремент/чтение, H/V-счётчики
NTSC/PAL, статус и сброс флагов, VBlank (уровень 6) и HBlank (уровень 4), DMA 68k→VRAM/CRAM/RAM,
128-КБ окно, fill/copy, disable; рендер backdrop/плоскостей A/B/палитр/flip/приоритетов, HScroll
режимов и VSRAM (включая 2-cell), окно (X/Y/L-форма), спрайты (размеры/column-major/flip/палитра/
цепочка/маска/overflow/collision/приоритет), shadow/highlight, левой колонки blanking, детерминизм;
интеграция с `GenesisMemory`/`runM68kEmulator`: VBlank и HBlank прерывания в `vector`-режиме
(обработчики в ROM), снятие кадра, повторный прогон идентичен, валидация параметров. Локально
проверена сверка с dev-оракулом (Genesis Plus GX): на кадре 119 Dune VRAM совпал побайтно (с учётом
word-swap внутреннего layout оракула), маска непрозрачных пикселей кадра — 100%, различие цветов —
только шкала 4-bit→5/6-bit RGB565 оракула и другой шаг палитровой анимации из-за приближённых тактов
CPU. Синтетический probe-ROM (палитра/тайлы/плоскость) даёт совпадение всех пикселей по компонентам.

**Ограничения 9.3.** Нет Z80/YM2612/PSG (этап 9.4); такты инструкций и H/V-тайминг приближённые
(нет построчной FIFO-задержки, точного HBlank-окна, interlace mode 2/режима 448 строк);
DMA синхронный (нет флага busy на время передачи, нет тайминга занятости шины); per-tile HScroll
(режим 0x03) трактуется как per-line по таблице GPGX-маски; тени/подсветка — по документированным
правилам без промежуточных LUT-квирков; формат кадра — активная область без overscan (320/256×224/240).
Для сверки с оракулом в 9.5–9.6 потребуется нормализовать цветовую шкалу и тайминг CPU/VDP.

## Этап 9.4: Z80 + YM2612 + SN76489 + DAC, handshake 68k↔Z80, захват PCM

`services/extractor/src/core/z80.ts` — детерминированный Z80 (`Z80Cpu`, `Z80Bus`): документированный
набор инструкций, префиксы CB/ED/DD/FD/DDCB/FDCB, 8/16-битная арифметика и флаги, DAA, строковые
LDIR/CPDR/INIR/OTIR, I/O (`IN/OUT (C)`, `IN/OUT (n)`; ED 70/71 обрабатываются как `IN (C)`/`OUT (C),0`),
прерывания IM0/1/2: INT сбрасывает IFF1 и IFF2, NMI копирует старый IFF1 в IFF2 и сбрасывает IFF1;
NMI, HALT, EI-задержка (один следующий опкод исполняется до приёма INT), RETI/RETN восстанавливает
IFF1 из IFF2. `DD/FD 66/6E/74/75` работают с обычными H/L, DDCB/FDCB с r≠6 дополнительно копируют
результат в регистр. Неизвестные опкоды трактуются как NOP и учитываются в
`unsupportedOpcodes`/`unsupportedSeen` (часть недокументированных инструкций поддержана: SLL,
ED 70/71, IXH/IXL, DDCB/FDCB).

`services/extractor/src/core/ym2612.ts` (с 12.2 реэкспорт
`packages/runtime/src/core/genesis-audio-hardware.ts`, модель в `genesis-audio-core.ts`) — `Ym2612`: 6 FM-каналов × 4 оператора, порты 0/1
(`writeAddress`/`writeData`/`write`), маппинг групп регистров S1/S3/S2/S4 → OP1..OP4, 8 алгоритмов,
feedback, TL, ADSR-огибающие (EG-клок = native/3, таблица затухания 96 дБ, KS/AR/D1R/D2R/D1L/RR),
LFO FMS/AMS, панорама, DAC на канале 6 (регистры 0x2A/0x2B, 8-bit unsigned, 0x80 — середина;
`dacEnabled` заменяет FM-выход канала 6), частичный key-on/off по маске битов регистра 0x28, таймеры
A (clock/72) и B (clock/1152) от `clockHz` (native = clock/144) и статус. Масштаб DAC (1.28/128 × 0.2)
и AC-фильтр выхода согласованы с эталоном GPGX. SSG-EG и CH3 special mode/CSM не разворачиваются.

`services/extractor/src/core/sn76489.ts` — `Sn76489`: 3 тональных канала + шум, 10-битные периоды,
4-битный аттенюатор (2 дБ/шаг; 15 = полная тишина), 15-битный LFSR white/periodic; делители шума
clock/512, /1024, /2048, mode 3 — тон канала 2; latch/follow-up запись; сброс обнуляет периоды и
ставит громкость 15.

`services/extractor/src/core/genesis-sound.ts` (с 12.2 синтез/фильтр/захват PCM делегируются браузерному `GenesisAudioHardware` из `packages/runtime/src/core/genesis-audio-hardware.ts`, см. `knowledge/audio-hardware.md`) — `GenesisSound`: 8 КБ Z80 RAM, банковое окно
`0x8000-0xFFFF` с зеркалированием ROM по степени двойки; handshake 68k↔Z80: `0xA11100` bus request
(писать 0x0100/0x0000; чтение bit0 — 0 при запросе/1 иначе), `0xA11200` reset (0x0100 — снять reset,
0 — удерживать; Z80 стартует в reset), `0xA00000-0xA01FFF` Z80 RAM, `0xA06000` bank и
`0xA04000-0xA04003` YM2612 доступны 68k только при `busGranted = busRequested && !z80Reset`;
PSG `0xC00011` доступен всегда (word на стыке PSG/VDP обрабатывает оба байта). Z80 обращается к
YM (`0x4000-0x4003`) и PSG (`0x7F11`) memory-mapped и через I/O (поддерживаются оба варианта).
Тактирование: Z80 ≈ 0.4667 цикла M68k, VDP VBlank/HInt (`notifyVdpIrq`) → Z80 INT (драйверы
GEMS/SMPS используют его как тик). Захват PCM: stereo Interleaved Int16 44.1 кГц (настраиваемая
`sampleRate`), сумма YM+PSG после AC high-pass фильтра (~14 Гц, `exp(-2π*14/sr)`, как у эталона) с
ограничением ±1; синтез выполняется только при `captureAudio=true`, иначе ведётся счётчик сэмплов.
`getCapturedPcm`/`getAudioCapture`/`summary`.

`GenesisMemory` маршрутизирует 68k-адреса звука (включая PSG внутри диапазона VDP; word-записи
контроллеров обрабатываются целиком), `runM68kEmulator`/`EmulatorStateTool` принимают
`audioSampleRate` (1000..192000), `captureAudio`, `includeSoundMemory`; результат дополнен `sound`
(`SoundStateSummary`: z80Reset/busRequested/busGranted/bank/z80/ym/psg/audio), `audio` (PCM base64),
`soundMemory` (Z80 RAM base64). CLI `render-audio <rom> [frames] [output-path] [--region ntsc|pal]
[--sample-rate hz]` сохраняет WAV только в `workspace/extracted/`.

**Проверка.** `tests/sound-hardware.test.ts` (16 тестов): Z80 арифметика/флаги/DAA/CB/ED/строковые/
IX/IY/прерывания/IFF/HALT; YM2612 тон ~440 Гц и clockHz, панорама, TL, key-off, частичный key-on,
DAC, таймеры A/B; SN76489 тон, аттенюатор/тишина, шум и делители; handshake/банк/порты/PSG-VDP
word-стык/детерминизм; `runM68kEmulator` с синтетическим ROM; `EmulatorStateTool` и CLI `render-audio`.
При установленном оракуле (`skipIf`) идёт сверка PCM с Genesis Plus GX: PSG (прямая запись 68k → тон
440 Гц, корреляция > 0.8 и совпадение числа полупериодов), Z80 handshake + memory-mapped PSG, DAC
YM2612 (ступени 0x00/0x40/0x80/0xFF: знак, амплитуда в пределах 15%, форма экспоненциального
AC-спада после выравнивания по пику, корреляция > 0.95). У эталона есть фиксированная задержка
аудиовыхода (~655 сэмплов), которая учитывается выравниванием.

**Ограничения 9.4.** YM2612/PSG — sample-based детерминированная модель, а не такт-в-такт кремний
(SSG-EG, CH3 special mode/CSM, точные LFO/огибающие упрощены); Z80/M68k-такты приближённые;
побитовое совпадение PCM с оракулом не гарантируется (сравнение по форме/амплитуде/частоте после
выравнивания); полный дифференциальный стенд реализован в 9.6 (`knowledge/differential-bench.md`,
`services/extractor/src/oracle/differential-bench.ts`, CLI `diff-bench`). На локальном прогоне Dune
120 кадров PCM эмулятора ещё тише эталона (RMS 0 против ~41) — стенд фиксирует это как
диагностируемый разрыв, а не как ошибку запуска.

## Связанные модули

- `services/extractor/src/core/m68k-emulator.ts` — ядро эмулятора (`runM68kEmulator`, `GenesisMemory`, `M68kState`, типы результата); этап 10.1: опция `collectCodeCoverage?: boolean` добавляет в результат `codeCoverage { entries[{address,hits}], uniqueInstructions, truncated }` (уникальные исполненные адреса инструкций, лимит 200 000, порядок по адресу); используется fuzz-покрытием `core/code-map.ts`;
- `services/extractor/src/core/code-map.ts` — карта кода/данных без конфига и CLI `code-map` (Этап 10.1, `knowledge/code-map.md`);
- `services/extractor/src/core/z80.ts` — Z80 CPU; `ym2612.ts`/`sn76489.ts` — реэкспорты моделей браузерного железа Runtime (`knowledge/audio-hardware.md`); `genesis-sound.ts` — handshake 68k↔Z80/ROM-окно/`soundTrace` поверх `GenesisAudioHardware` (9.4 + 12.2);
- `packages/runtime/src/core/vdp.ts` — VDP (регистры/память/DMA/прерывания/растеризация, Этап 9.3;
  с 12.1 — браузерное железо Runtime, снимки/Canvas/golden — `knowledge/vdp-renderer.md`); `services/extractor/src/core/vdp.ts` — реэкспорт;
- `tests/m68k-cpu-full.test.ts`, `tests/m68k-standard-suite.test.ts`, `tests/helpers/m68000-suite.ts` — тесты 9.2;
- `tests/vdp.test.ts` — тесты VDP и интеграции с эмулятором (9.3);
- `tests/sound-hardware.test.ts` — тесты Z80/YM2612/SN76489/DAC, handshake и сверки PCM с эталоном (9.4);
- `scripts/fetch-m68000-vectors.mjs` — загрузка стандартных векторов SingleStepTests/m68000;
- `services/extractor/src/tools/emulator-state-tool.ts` — инструмент `EmulatorStateTool` (`emulate_m68k`) с валидацией,
  `vdpRegion`/`captureVdpFrames`/`includeVdpMemory` и записью JSON в `workspace/extracted/`;
- `services/extractor/src/core/m68k.ts` — детерминированный перевод M68k→TS (Этап 5.1);
- `services/extractor/src/oracle/differential-bench.ts` — дифференциальный стенд «эмулятор vs оракул», кэш эталонных трасс и CLI `diff-bench` (Этап 9.6, `knowledge/differential-bench.md`);
- `knowledge/m68k-to-ts.md`, `knowledge/logic-patterns.md`, `knowledge/vdp-registers.md` — соглашения по логике, VDP и шаблонам.
