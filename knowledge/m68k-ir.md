# M68k → IR и AOT-бэкенды TS/WASM (Этап 11.1)

Модули `services/extractor/src/core/`:

- `m68k-ir.ts` — детерминированный декодер MC68000 из ROM-байтов в версионируемый IR `m68k-ir` v1 с точной семантикой флагов (`N/V/Z/C/X`), zod-схема, валидация, канонический `contentHash`, JSON round-trip.
- `m68k-ts-backend.ts` — генерация читаемого TypeScript-модуля из IR (одна функция `runM68kCore` + хелперы флагов/EA/BCD/сдвигов).
- `m68k-wasm-backend.ts` — генерация бинарного WebAssembly MVP-модуля из того же IR (экспорт `run(stepBudget, cycleBudget)` — относительные бюджеты на вызов — + глобальные регистры) и загрузчик `loadM68kWasmModule`.
- `m68k-native-core.ts` — AOT-компиляция набора функций ROM в артефакты `*.core.ir.json`, `*.core.ts`, `*.core.wasm` и подписанный `native-core.json` (SHA-256, `contentHash`, проверка манифеста).

## CLI и AOT на сборке пака

```bash
node dist/index.js recompile <rom-path> [address] [instruction-count] \
  [--output <dir>] [--from-code-map] [--max-functions n]
```

- `address` — чётный адрес >= 2 (hex/число); по умолчанию reset PC из вектора `0x4` ROM.
- `instruction-count` — 1..10000 (по умолчанию 128); окно декодируется последовательно.
- `--from-code-map` — взять функции из статической карты `code-map` (без fuzz), `--max-functions` 1..2048 (16); позиционные address/instruction-count не используются (их передача — ошибка).
- `--output` — каталог только внутри `workspace/extracted/` (path-guard + realpath/symlink); по умолчанию `workspace/extracted/<slug-rom-файла>/core/`.
- ROM читается только из `workspace/` (`resolveExistingInsideWorkspace`). Пишутся только `*.core.ir.json`, `*.core.ts`, `*.core.wasm` и `native-core.json`.

`extract-all` на этапе сборки пака также компилирует AOT: функции из `manifest.logic.functions` (если есть), иначе reset-точку входа в `workspace/extracted/<game>/core/`. Ошибка AOT помечает пайплайн ошибкой (как остальные секции). Включение точного ядра в `Base Pack` (`core`-секция с base-only ассетами `assets/core/…`, `exact-core` v1, карта функций `resolveBasePackFunctionMap`) — этап 11.5, см. `knowledge/exact-core-base-pack.md`.

## Формат IR (`m68k-ir` v1)

```jsonc
{
  "schemaVersion": 1,
  "format": "m68k-ir",
  "generator": "ai-gen-reverser/m68k-ir",
  "generatorVersion": "0.1.0",
  "entryAddress": 131584,          // 0x000202
  "instructions": [
    {
      "kind": "alu",               // дискриминированный union (43 вида узлов)
      "address": 131584,
      "opcode": 23664,             // 0x5C70
      "mnemonic": "addq.w",
      "text": "addq.w #6, d0",
      "size": 2,                   // 1 | 2 | 4
      "byteLength": 2,
      "nextAddress": 131586,
      "cycles": 4,                 // базовые такты (уточняются бэкендами для ветвей/сдвигов/DBcc)
      "operation": "add",
      "src": { "kind": "imm", "value": 6 },
      "dst": { "kind": "dreg", "register": 0 }
    }
  ],
  "warnings": [],
  "contentHash": "<sha256 канонического JSON без contentHash>"
}
```

Эффективные адреса (`src`/`dst`, `ea`, `target`) — нормализованные узлы: `dreg`, `areg`, `ind`, `postinc`, `predec`, `disp`, `indexed`, `absw`, `absl`, `pcdisp`, `pcindexed`, `imm` (`value` уже замаскирован по размеру, `absw.displacement` — знаковое 16-битное, `pcBase` — абсолютный адрес слова расширения).

Узлы инструкций: `move`, `moveq`, `alu` (`add/sub/and/or/eor/cmp`), `addressAlu` (`ADDA/SUBA/CMPA`, `ADDQ/SUBQ` в `An`), `addx`, `cmpm`, `bcd` (`ABCD/SBCD`), `nbcd`, `unary` (`clr/neg/negx/not/tst/tas`), `ext`, `swap`, `mul`, `div`, `shift` (`as/ls/rox/ro`, память/регистр), `bit` (`btst/bchg/bclr/bset`), `moveToCcr/moveToSr/moveFromSr`, `moveUsp`, `logicToStatus` (`ORI/ANDI/EORI` в CCR/SR), `exg`, `link/unlk`, `movem`, `movep`, `chk`, `branch`, `dbcc`, `scc`, `jump`, `lea`, `pea`, `rts/rte/rtr/nop/reset`, `stop`, `trap`, `trapv`, `illegal`, `exception` (`line-a`/`line-f`), `unsupported`.

### Точная семантика флагов

- Арифметика/логика/сравнения: `_setAddFlags`, `_setSubFlags`, `_setLogicFlags` (TS и WASM реализуют одни и те же формулы): `N` — знаковый бит результата, `Z` — ноль результата (с `preserveZ` для `ADDX/SUBX/NEGX` и BCD), `V` — знаковое переполнение (`~ (a^b) & (a^res)` для сложения, `(a^b) & (a^res)` для вычитания), `C`/`X` — перенос/заём; `CMP`/`CMPA`/`CMPM`/`CHK`/`TST` не меняют `X`; логические операции/`MUL`/`DIV` очищают `V`/`C`, `X` сохраняется.
- `DIVS`/`DIVU`: переполнение (`N=1,Z=0,V=1,C=0`, `Dn` не меняется); деление на 0 — halt `division-by-zero` с 4 тактами (halt-режим, как встроенный эмулятор `M68kState`).
- `ABCD/SBCD/NBCD` — алгоритмы MC68000 (как в эмуляторе), включая не-BCD нибблы и `preserveZ`.
- Сдвиги/вращения: `AS/LS/ROX/RO` влево/вправо, `count=0` (динамический регистр) — `V=0`, `C=X` только для `ROX`, `X` сохраняется; `ASL` выставляет `V` по смене знака; `RO*` не меняют `X`.
- `CHK.W`: `Z=(value==0)`, `V=0`, `C=0`, `N=(value<0)`; trap при `value<0 || value>bound`.
- Модификация частичных регистров (`Dn.b/w`) сохраняет старшие биты; запись в `An` словом знаково расширяет до 32 бит (кроме `ADDQ/SUBQ` в `An` — 32-битная арифметика).

## TS-бэкенд

`emitM68kTypeScript(program)` возвращает самодостаточный TS-модуль (без импортов): интерфейсы `M68kCoreMemory`, `M68kCoreState`, `M68kCoreRunOptions`, `createM68kCoreState(overrides?)`, `runM68kCore(memory, state, options?)`, класс `M68kCoreFault`. Каждая IR-инструкция — отдельный `case <address>` с комментарием ассемблера; чтение/запись памяти идут через переданную шину с маскированием адреса 24 битами и проверкой чётности (нечётное слово/лонг → `M68kCoreFault("address-error")`).

```ts
import { buildM68kIrProgram } from "@ai-gen-reverser/extractor/core/m68k-ir.js";
import { emitM68kTypeScript } from "@ai-gen-reverser/extractor/core/m68k-ts-backend.js";

const program = buildM68kIrProgram(romBytes, { entryAddress: 0x200, instructionCount: 128 });
const tsSource = emitM68kTypeScript(program);
```

Состояние: `{ d: number[8], a: number[8], sr, pc, usp, ssp, steps, cycles, halted, stopReason }`. `stopReason` — строка (`returned`, `step-limit`, `cycle-limit`, `stop`, `trap`, `illegal`, `line-a`, `line-f`, `unsupported-opcode`, `division-by-zero`, `address-error`, `out-of-range`, `indirect-bounds` для связанной программы 11.2) или `null` до остановки. Бесконечный цикл ограничивается `step-limit`/`cycle-limit` при `halted=false`; `maxCycles=0` (как и отсутствие опции) означает «без лимита тактов» в обоих бэкендах. В WASM-бэкенде счётчики `cycles`/`steps` и порог `refreshCycles` внутри i32, а аргументы экспорта `run` — относительные бюджеты на вызов `0..2^31-1`: `stepBudget` (`0` — ни одного шага) и `cycleBudget` (`0` — ни одного такта). Целевые значения считаются как `счётчик + бюджет` в i32, проверки разностные в окне `2^31` (`(value - target) <u 0x80000000`), поэтому пересечение границы `2^32` не ломает лимиты (в т.ч. точное кратное `2^32` от базы). Загрузчики `loadM68kWasmModule`/`loadNativeCoreWasm` сохраняют API абсолютных `maxSteps`/`maxCycles` (`maxCycles=0` — без лимита: на вызов передаётся максимальный бюджет `2^31-1` тактов, при исчерпании — `cycle-limit`, следующий вызов продолжает с текущих счётчиков), хранят в JS полные значения счётчиков (до `2^53`), восстанавливают их после `run` по дельте младших 32 бит и передают в WASM относительный остаток от базы, зажатый в `0..2^31-1` (неположительный остаток — `0`, слишком большой — `2^31-1`). Один вызов `run` исполняет не более `2^31-1` шагов и `2^31-1` тактов бюджета (плюс перелёт одной инструкции).

## WASM-бэкенд (ABI)

`emitM68kWasm(program)` возвращает бинарный модуль WebAssembly MVP без линейной памяти и без Node-зависимостей; `loadM68kWasmModule(bytes)` инстанцирует его и возвращает `{ run(memory, state, options) }`.

Импорты `env` (host-шина):

- `read8/read16/read32(address: i32) -> i32` — адрес уже замаскирован `0xFFFFFF`;
- `write8/write16/write32(address: i32, value: i32)` — значение уже замаскировано по размеру.

Экспорт:

- `run(stepBudget: i32, cycleBudget: i32) -> i32` — исполняет инструкции, пока `halted`/halt-причина/исчерпан бюджет; бюджеты относительные `0..2^31-1`, `stepBudget=0` — ни одного шага, `cycleBudget=0` — ни одного такта; возвращает 0; причина в глобальной переменной `stopReason`. JS-обёртки (`loadM68kWasmModule`/`loadNativeCoreWasm`) принимают абсолютные `maxSteps`/`maxCycles` (`maxCycles=0` — без лимита, на вызов `2^31-1` тактов) и сами пересчитывают бюджеты от текущих счётчиков состояния. Аргументы сырого экспорта вне диапазона `0..2^31-1` (отрицательные, `NaN`/`Infinity` на JS-стороне) не определены; обёртки нормализуют/зажимают значения и дают fail-closed лимит.
- мутабельные i32-глобалы `d0..d7`, `a0..a7`, `sr`, `pc`, `usp`, `ssp`, `steps`, `cycles`, `halted`, `stopReason`.

Коды `stopReason`: `0 none`, `1 returned`, `2 step-limit`, `3 cycle-limit`, `4 stop`, `5 trap`, `6 illegal`, `7 line-a`, `8 line-f`, `9 unsupported-opcode`, `10 division-by-zero`, `11 address-error`, `12 out-of-range`, `13 indirect-bounds` (`M68K_WASM_STOP_REASONS`). Диспетчер по `pc` маскирует адрес 24 битами (`pc & 0xFFFFFF`), как шина Genesis/эмулятор.

Внутренние функции-хелперы: `cond(cc)`, `mask(bits)`, `setLogicFlags`, `setAddFlags`, `setSubFlags`, `shiftValue`, `bcdSubtract`, `bcdAdd` — те же формулы флагов, что в TS-бэкенде. Диспетчер по `pc` — сбалансированное бинарное дерево сравнений; неизвестный адрес даёт halt `out-of-range`. Проверка нечётного PC/адреса данных даёт `address-error`. Временные локальные слоты переиспользуются между инструкциями (в функции `run` декларируется максимум одновременно нужных локальных), а секции/тело модуля собираются без больших spread-массивов, поэтому окна до 10000 инструкций не упираются в лимиты стека JS/локальных WASM.

## AOT-манифест (`native-core` v1)

`compileNativeCore(rom, requests)` и `native-core.json` (адрес вне ROM, дубли id, нечётные/невалидные адреса и `instructionCount` вне диапазона отклоняются до декодирования; предупреждения детерминированно усекаются до 256 на функцию и 1024 на манифест с итоговой строкой `... N warning(s) omitted (limit ...)`, в IR — до 1024 с той же сводкой):

```jsonc
{
  "schemaVersion": 1,
  "format": "native-core",
  "generator": "ai-gen-reverser/native-core",
  "generatorVersion": "0.1.0",
  "rom": { "size": 65536, "sha256": "..." },
  "functions": [
    {
      "id": "entry:0x000200",
      "name": "sub_0200",
      "entryAddress": 512,
      "instructionCount": 3,
      "irHash": "...",                  // contentHash m68k-ir
      "irFile": "entry_0x000200.core.ir.json",
      "typescriptFile": "entry_0x000200.core.ts",
      "wasmFile": "entry_0x000200.core.wasm",
      "typescriptBytes": 1234,
      "wasmBytes": 567,
      "typescriptSha256": "...",
      "wasmSha256": "...",
      "warnings": []
    }
  ],
  "warnings": [],
  "contentHash": "..."
}
```

Проверки: `parseNativeCoreManifest`, `parseNativeCoreManifestJson`, `validateNativeCoreManifest`, `stringifyNativeCoreManifest`, `computeNativeCoreHash`; отклоняются дубли id/путей, небезопасные пути, нечётный/невалидный `entryAddress`, неверные размеры/хеши и `contentHash`. Детерминизм: одинаковые ROM и запросы дают побайтно одинаковые IR/TS/WASM/манифест.

## Покрытие и ограничения

- Семантика сверена с `runM68kEmulator` (halt-режим) на синтетических сценариях: MOVE/MOVEA/MOVEQ и EA, ADD/SUB/AND/OR/EOR/CMP + immediate/quick/An, ADDX/SUBX/CMPM/BCD/NBCD, MULU/MULS/DIVU/DIVS (включая переполнение и деление на 0), сдвиги/вращения (включая count=0 и память), битовые операции, EXT/SWAP/EXG, MOVEM/MOVEP, LINK/UNLK, LEA/PEA, JSR/BSR/JMP/RTS/RTE/RTR, Bcc/DBcc/Scc, CHK, STOP/TRAP/TRAPV/ILLEGAL/line-a/line-f, неподдерживаемые кодировки, нечётные адреса, лимиты шагов.
- HLE-устройства, память/прерывания/таймеры и покадровая синхронизация рекомпилированного ядра реализованы в 11.3 — см. `knowledge/hle-genesis.md` (`hle-genesis.ts`, `m68k-hle-runtime.ts`, `recompile --link --run`). В 11.4 `runM68kHle` доставляет по векторам `TRAP/TRAPV/CHK/ILLEGAL/LINE-A/F/DIV0` и `trace` (`exceptionMode: "vector"`), автоматически переключается на запасную динамическую интерпретацию (`M68kState`) для нестатических случаев с пометкой причин/адресов/диапазонов, а стенд `runEquivalenceBench`/CLI `equivalence` сравнивает HLE-ядро с оракулом на скриптах и fuzz-сценариях — см. `knowledge/m68k-equivalence.md`; `address-error` compiled-ядра всегда halt (fallback не перехватывает), привилегии compiled-ядро не проверяет; полный 14-байтный кадр `address-error`/привилегии/trace доступен в `M68kState`/эмуляторе и динамическом fallback, если он уже включён другим триггером. Артефакт `exact-core` v1 в `Base Pack` и карта функций с реализациями для диспетчера — `knowledge/exact-core-base-pack.md` (этап 11.5). Межфункциональная линковка всей программы, код в RAM, jump-таблицы и косвенные вызовы с проверкой границ реализованы в 11.2 — см. `knowledge/m68k-linked-program.md`.
- PC-relative EA используют абсолютный `pcBase`, зафиксированный при декодировании по исходному адресу; при исполнении кода по тем же адресам это точно совпадает с эмулятором.
- `unsupported`-узел сохраняет адрес/опкод и даёт halt `unsupported-opcode` (в halt-режиме); HLE-рантайм 11.4 по `unsupported-opcode` переключается на динамический `M68kState` (`fallback`) и помечает адрес/причину, если fallback не отключён.
- Такты инструкций в IR/TS/WASM уточнены в 12.6 по таблице GPGX (см. раздел ниже); `M68kState`/`runM68kEmulator` по-прежнему использует приближённые формулы (`eaCycles`) и не претендует на потактовую точность MC68000.

## Этап 12.6: точные такты GPGX (IR → TS/WASM)

- Статические формулы `cycles` исправлены по таблице GPGX (EA с учётом размера, LEA/PEA/JSR/JMP,
  MOVEM, битовые операции включая BCLR-quirk, ADDX/BCD, CMPM, сдвиги по размеру, MOVE from SR,
  MOVEP, Scc, DBcc 12 base). Динамические такты вычисляются в бэкендах: условные переходы
  (not-taken 8 short / 12 word), DBcc (10 taken / 12 fallthrough / 14 expired), Scc +2 для Dn,
  сдвиги 6/8 + 2*count с SKIP_BUS_REFRESH для регистрового count, битовые +2 для Dn старшего
  бита, CHK exception, MULU/MULS/DIVU/DIVS по алгоритмам GPGX.
- Bus-refresh: `refreshCycles` (глобал #25 WASM, `refreshCycles: 62` в TS) проверяется после
  инструкции; при `cycles >= refreshCycles` добавляется 2 такта и порог сдвигается
  `oldCycles + 128`.
- `M68kState`/`runM68kEmulator` сохраняют прежнюю приближённую модель тактов: тесты IR/linked
  сверяют семантику и положительность тактов, точные значения проверяются timing-тестами
  HLE/compare-static против таблицы GPGX; точные значения и паритет TS↔WASM по циклам
  зафиксированы в `tests/timing-model.test.ts` (EA/MOVE/ADD, Bcc/DBcc/Scc, сдвиги, битовые,
  CHK, MUL/DIV, bus-refresh, reset-сдвиг HLE, `hleInterruptCycles`, `lineBoundaryCycles`).
