# M68k → TypeScript: детерминированный перевод логики (Этап 5.1)

Документ описывает, как `LogicConverterTool` и `services/extractor/src/core/m68k.ts` переводят
дизассемблированную функцию Motorola 68000 из Sega Genesis ROM в TypeScript,
какие инструкции поддержаны, как читать сгенерированный код и где проходят
границы этапа. Поиск/именование ключевых функций (`LogicAnalyzerAgent`,
`TeamLeadAgent`, `logic.functions`, шаблоны Genesis) и комментарии `Description`/
`Note: Detected signature ...` описаны в [`logic-patterns.md`](./logic-patterns.md)
(Этап 5.2).

## Назначение и границы

- **Детерминированный фундамент**: одинаковый вход (вывод `r2 pd`) всегда даёт
  одинаковый TS-модуль. LLM на этом этапе не используется.
- Переводится **одно окно инструкций** (1..1000, по умолчанию 100) с заданного
  адреса. Границы функции определяются грубо: окно заканчивается по
  `instructionCount`; `rts`/`rte`/`rtr`/`stop`/`trap`/`illegal` завершают
  выполнение сгенерированной функции (`return;`), но не обрезают остальные
  `case`.
- Результат — **синтаксически валидный самодостаточный TS-модуль**, пригодный
  как основа для чтения, аннотирования и последующего LLM-анализа. Это не
  полный эмулятор 68000: прерывания, исключения, тайминги шины, M68k-стек
  вызовов и периферия Genesis моделируются лишь через `M68kMemory`.

## Использование

```bash
# CLI (после npm run build / docker-compose build)
node dist/index.js analyze-function \
  "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  0x4000 50

# явный путь (только внутри workspace/extracted/) и имя не из CLI
node dist/index.js analyze-function \
  "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  0x4000 50 extracted/dune/logic/custom.ts
```

- `address` — hex-строка `0x...` или число; по умолчанию имя функции
  `sub_<hex адреса>` (`sub_4000`, `sub_0200`).
- `instructionCount` — целое `1..1000`, по умолчанию `100`.
- `outputPath` — относительно `workspace` (или абсолютный) и только внутри
  `workspace/extracted/`; проверяется path-guard с учётом symlink.
- Без `outputPath` CLI кладёт файл в
  `extracted/<game>/logic/<snake_name>.ts` (`RomInspectorAgent` определяет
  `<game>` по `games-configs/<id>.json` / имени ROM).
- `LogicConverterTool` (`name: "translate_m68k_function"`):
  `{ romPath, address, instructionCount?, name?, description?, callTargets?, outputPath? }` →
  `{ savedPath, name, address, endAddress, instructionCount, typescript, warnings, analysisWarnings, signatures, suggestedName, calls }`.
  `warnings` — неподдерживаемые инструкции конвертера (собираются напрямую из `translateInstruction`),
  `analysisWarnings` — предупреждения анализа сигнатур (`services/extractor/src/core/logic.ts`, также попадают в шапку TS как `Note: Analysis warning: ...`),
  `signatures`/`suggestedName` — найденные сигнатуры и предложенное авто-имя.
  `callTargets: [{ address, name }]` — необязательная карта известных прямых целей вызовов
  (`address` — hex/число, `name` — валидный TS-идентификатор); `calls` — извлечённые из окна
  прямые вызовы/хвостовые переходы `{ instructionAddress, targetAddress, mnemonic, kind: "call" | "tail" }`
  (адреса — числа).
  Дизассемблер (`DisassemblerTool`) можно подменить в конструкторе для тестов.

## Формат сгенерированного модуля

```ts
export interface M68kMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}
export type M68kSize = "b" | "w" | "l";

export function sub_4000(memory: M68kMemory): void {
  let d0 = 0, ..., d7 = 0;
  let a0 = 0, ..., a6 = 0, sp = 0;
  let sr = 0x2700;
  const flags = { n: 0, z: 0, v: 0, c: 0, x: 0 };
  let pc = 0x004000;
  // хелперы read*/write*, _mask, _bits, _signExtend, _writeD, _writeA,
  // _setLogicFlags, _setAddFlags, _setSubFlags, _getCCR, _setCCR, _shift
  while (true) {
    switch (pc) {
      case 0x004000: {
        // 0x00004000 ... исходная строка r2
        ...
        pc = 0x004002;
        break;
      }
      ...
      default: {
        return;
      }
    }
  }
}
```

### Соглашения

- Адреса в `case` и комментариях — 6 hex-цифр с префиксом `0x`
  (`0x004000`); `address`/`endAddress` в результате инструмента — в том же
  формате (`0x004000`).
- `a7` в сгенерированном коде называется `sp` (в том числе в `MOVEM`-списках).
- Регистры 32-битные беззнаковые (`>>> 0`). Операции `.b`/`.w` к `Dn`
  сохраняют старшие биты (`_writeD`), запись в `An` словом знаково
  расширяет до 32 бит (`_writeA`).
- Флаги — объект `{ n, z, v, c, x }` (0/1); `sr` хранит старшую часть
  (`0x2700` по умолчанию), `_getCCR()`/`_setCCR()` собирают/разбирают
  младшие 5 бит CCR. `CMP`/`CMPI`/`CMPA` не меняют `X` (`affectX = false`).
- Каждая инструкция — отдельный `case` по своему адресу; если инструкция не
  завершает функцию и не выставляет `pc` явно, в конец добавляется
  `pc = <следующий адрес>`. Ветви/вызовы/циклы задают `pc` и сохраняют
  управляющий поток (в т.ч. переходы на адреса за пределами окна: сработает
  `default: return`).
- `JSR`/`BSR` кладут адрес следующей инструкции в стек (`sp -= 4;
  write32(sp, next)`) и прыгают на target; `RTS` — `return;` (адрес возврата
  восстанавливается стеком эмулятора/вызывающего кода, а не внутри функции).
  Если в `callTargets` передан адрес цели, перед инструкцией появляется
  комментарий `// jsr -> <name> (0x000400)` (также для `bsr`/`jmp`), а сама
  последовательность `sp`/`write32`/`pc = _target` не меняется.
- `M68kMemory` — единственная точка ввода-вывода: чтение/запись ROM/RAM,
  VDP (`0xC00000`), YM2612 (`0xA04000`/`0x4000`), I/O (`0xA10000`) идут через
  `memory.read*/write*` с маской 24 бит (`address & 0xffffff`).
- Неподдерживаемая инструкция не роняет конвертацию: в `case` появляется
  `// TODO(unsupported): <мнемоника операнды>`, а строка попадает в
  `warnings` результата и в вывод CLI.

### Парсер вывода r2

`parseM68kDisassembly` ожидает строки вида `0x00004000  4e71  nop`
(адрес, hex-байты, мнемоника/операнды; комментарии после `;` отбрасываются).
Плагин `r2` `m68k` (Capstone) печатает:

- immediate **без `#`**: `moveq 0x0, d0`, `addq.w 0x1, d0`;
- абсолютные адреса с суффиксом `.w`/`.l`: `move.w 0x8004, 0xc00004.w`;
- PC-relative как абсолютный target: `lea 0x000302(pc), a0`;
- регистры `d0..d7`, `a0..a7`, `sp`, `pc`, `sr`, `ccr` (и `r0..r15` в
  некоторых профилях).

Чтобы не путать `moveq 0x0, d0` с обращением к памяти, операнды-источники
разбираются с учётом роли (`parseM68kSourceOperand`): число без `#` и без
суффикса `.w`/`.l` в позиции источника — immediate; в позиции приёмника —
абсолютный адрес. `splitM68kOperands` режет по запятым верхнего уровня (не
внутри скобок), поэтому `0x10(a0, d0.w*4), d1` разбирается корректно.

## Поддержанные инструкции и перевод

| Группа | Мнемоники | Что генерируется |
| --- | --- | --- |
| Пустые/терминальные | `nop`, `reset`, `rts`, `rte`, `rtr`, `trap`, `stop`, `illegal` | комментарий; для терминальных — `return;` |
| Перемещение | `move`, `movea`, `moveq`, `lea`, `pea` | `read*`/`write*`, `_writeD`/`_writeA`, `_setLogicFlags` (кроме `MOVEA`/в `SR`/`CCR`), `_signExtend` для `moveq` |
| Арифметика | `add`, `addx`, `adda`, `addq`, `addi`, `sub`, `subx`, `suba`, `subq`, `subi` | `_setAddFlags`/`_setSubFlags` (для `ADDX`/`SUBX` — с `flags.x` и preserve-Z), `ADDA`/`ADDI` к `An` без флагов |
| Логика | `and`, `andi`, `or`, `ori`, `eor`, `eori`, `clr`, `tst`, `not`, `neg` | `_setLogicFlags`, `_setSubFlags(0, _d, …)` для `NEG`; `ANDI/ORI/EORI` к `CCR`/`SR` |
| Сравнение | `cmp`, `cmpa`, `cmpi` | `_setSubFlags(..., affectX=false)`, `CMPA` сравнивает 32-битный `An` со знаково расширенным источником |
| Умножение/деление | `mulu`, `muls`, `divu`, `divs` | `Math.imul`/`*`; деление с проверкой переполнения (`V`) и нулевого делителя (`return;`) |
| Биты | `btst`, `bchg`, `bclr`, `bset` | `flags.z`, бит в `Dn` (`& 31`) или байте памяти (`& 7`) |
| Сдвиги/вращения | `lsl`, `lsr`, `asl`, `asr`, `rol`, `ror` | `_shift(kind, value, count, size)` (счётчик — `#imm`, `Dn` или 1) |
| Стек/фрейм | `link`, `unlk`, `movem` | `write32`/`read32`, `sp`, `MOVEM.W` при загрузке знаково расширяет слово; `a7` → `sp` |
| Регистры/байты | `swap`, `ext`, `exg`, `tas` | обмен половинами/байтами, `TAS` выставляет `flags.z` и бит 7 |
| Управление | `bra`, `bsr`, `jmp`, `jsr`, `Bcc` (`beq/bne/bhi/bls/bhs/blo/bcc/bcs/bge/blt/bgt/ble/bvc/bvs/bpl/bmi/bt/bf`), `DBcc` | `pc = target` / условный `if` / декремент младшего слова `Dn` с переходом, пока счётчик ≠ `-1` |

Эффективные адреса: `Dn`, `An`, `#imm`, `(An)`, `(An)+`, `-(An)`,
`d16(An)`, `d16(PC)` (абсолютный target из r2), `d8(An, Dn.w/l*scale)`,
`d8(PC, …)` (абсолютный base из r2) и абсолютные адреса. Для `(An)+`/`-(An)`
инкремент/декремент выполняется на размер операнда (1/2/4). Для RMW-инструкций
(`add/sub/and/or/eor/not/neg/сдвиги/btst..bset/tas`) эффективный адрес вычисляется
один раз (`const _ea = ...`): чтение и запись идут по нему, а `(An)+`/`-(An)`
меняют регистр ровно один раз (после чтения для `(An)+`, до чтения для `-(An)`).

## Именованные цели вызовов и межфункциональный граф (Этап 6.6)

- `resolveDirectTransferTarget(inst)` (экспорт `services/extractor/src/core/m68k.ts`) возвращает
  абсолютный адрес цели прямого `BRA`/`BSR`/`JMP`/`JSR` (абсолютный адрес,
  immediate или PC-relative с учётом r2-синтаксиса) либо `null` для косвенных
  форм (`jsr (a0)`, `jmp d16(a0, d0.w*4)`, jump-таблицы).
- `services/extractor/src/core/call-graph.ts` — чистый детерминированный модуль:
  - `extractM68kCallSites(instructions)` — прямые `jsr`/`bsr` (`kind: "call"`) и
    прямые `jmp` (`kind: "tail"`);
  - `buildCallGraph(functions)` — узлы `{ key, name, address, endAddress, calls, callers }`
    (уникальные разрешённые цели/вызывающие в порядке появления) и рёбра
    `{ from, fromAddress, instructionAddress, to, toAddress, mnemonic, kind }`
    (адреса — hex-строки `0x000400`); цель разрешается по точному старту функции
    или попаданию в `[address, endAddress)`; неразрешённые цели попадают в
    `unresolvedTargets` (уникальные, по возрастанию), циклы — в `cycles`
    (сильно связные компоненты размера > 1 или самовызовы, алгоритм Тарьяна);
    дубликаты ключей функций отклоняются;
  - `callGraphSummary(graph)` — короткая сводка для CLI/логов.
- `LogicAnalyzerAgent.analyze` передаёт в `callTargets` адреса/имена всех
  выбранных функций плана (поэтому `JSR`/`BSR`/`JMP` на известные функции
  получают именованные комментарии в TS), собирает `calls` из результатов
  конвертации и возвращает `callGraph`; `TeamLeadAgent` пробрасывает его,
  `FullReverseAgent` кладёт в `manifest.logic.callGraph`, а
  `renderFullReportMarkdown` рендерит секцию `### Call graph` (таблица
  `Caller | At | Target | Target address | Kind`, `Unresolved call targets`,
  `Recursion/cycles` или `_No direct calls detected._`).

## Ограничения и подводные камни

- **Только окно инструкций**: вызовы других функций не раскрываются,
  границы функции не определяются (можно захватить инструкции соседней
  функции); переходы за пределы окна приводят к `default: return`. Граф
  вызовов (6.6) строится по прямым статическим целям в пределах известных
  проанализированных функций: косвенные вызовы/jump-таблицы не разрешаются,
  цели вне плана попадают в `unresolvedTargets`, а именованные комментарии
  вызовов не превращают TS-модуль в реальные межфайловые вызовы функций.
- **Нет семантики исключений/прерываний**: `div` на ноль и `trap`/`stop`/
  `rte`/`rtr`/`illegal` завершают функцию (`return;`) вместо вектора
  исключения; `SR`/привилегированный режим упрощены.
- **Нет точного тайминга и M68k-стека вызовов**: `RTS` — `return;`, поэтому
  при исполнении сгенерированного TS `JSR` к другой функции не вернётся в
  середину switch-машины без внешнего диспетчера.
- **Флаги**: `_shift` упрощает `V` для `ASL`/вращений; `DIV` оставляет
  `N`/`Z` неопределёнными при переполнении; `MOVE` к `SR`/`CCR` и `TAS`
  моделируют основные биты, но не все привилегированные эффекты.
- **Форматы данных**: 68020+ (Bitfield, 32-битные индексы с полным
  расширением `([...], disp)`, `MOVEC`, FPU/MMU) не поддержаны — они уйдут в
  `TODO(unsupported)`. Сжатые/табличные данные и jump-таблицы (`JMP (An)`,
  `JMP d16(PC)`) не распознаются как паттерны высокого уровня.
- **Синтаксис r2**: парсер рассчитан на вывод `r2 pd` с плагином `m68k`
  (Capstone, `scr.color=0`). Другие синтаксисы (GNU с `#`/дисплейсментами,
  `r0..r15` в старых профилях) поддержаны частично.
- **Именование**: `LogicConverterTool` по умолчанию даёт `sub_<addr>` и
  `snake_case`-файл, но принимает `name`/`description` и добавляет комментарии
  сигнатур. Осмысленные имена (`readJoystickInput`, `updateUnitPosition`,
  `calculateCombat`) и `Description` задаёт `LogicAnalyzerAgent` (Этап 5.2:
  конфиг `logic.functions`, LLM или авто-имя по сигнатурам ROM).

## Типовые паттерны Genesis и как их читать в TS

Краткие шаблоны и правила именования собраны также в [`logic-patterns.md`](./logic-patterns.md).

### Чтение джойстика (I/O порт `0xA10003` и т.п.)

```asm
; move.b $A10003, d0 ; andi.b #$C0, d0 ; rts
```

В TS это будет `_v = read8(0xA10003); ... _setLogicFlags(...)`. При анализе
ищите константы `0xA10000–0xA1001F` (порты контроллеров) и последующие
битовые маски/сдвиги; учитывайте, что реальное чтение порта требует записи
в `0xA10002`/`0xA10003` для переключения направления — смотрите соседние
`move.b`/`move.w` по этим адресам.

### Цикл ожидания VBlank (опрос статуса VDP `0xC00004`)

```asm
; wait: btst #3, $C00004 ; beq.s wait ; rts
```

В TS — `while`-подобная state machine: `case wait` содержит
`flags.z = ... read8/read16(0xC00004) ...`, затем условный `if (...) pc =
0x...` обратно на тот же `case`. Ищите циклы с `btst` по `0xC00004` и
переход `Bcc` на меньший адрес; бит 3 (0x0008) — вертикальный blanking.

### Доступ к структурам юнитов/объектов

Смещения вида `0x10(a0)`, `(a0)+`, `-(sp)` после `LEA`/`MOVEA` — это поля
структур и стековый фрейм. В TS они превращаются в
`read16(((a0 + 0x10) >>> 0))`, `_writeD` и т.п. Полезно восстанавливать
имена полей по константам-смещениям и вызовам `JSR` рядом; `LINK A6,#-N` /
`UNLK A6` задают локальный фрейм (отрицательное смещение — резервирование
стека, в коде оно уже знаково расширено).

### Таблицы и jump-таблицы

`LEA table(pc), a0` + `MOVE.W (a0, d0.w), d1` + `JMP` по вычисленному
адресу в окне 5.1 не сворачиваются в `switch` — они останутся
последовательностью `read*` и `pc = _target`. Это кандидат для ручного или
LLM-анализа: проверяйте `(pc)`-адреса, `d8(An, Dn.w)` и `JMP/JSR (An)`.

### VDP/DMA и порты

Записи в `0xC00000` (data), `0xC00004` (control), `0xA04000`/`0xA04001`
(YM2612), `0x4000`/`0x4001` (Z80 window) видны как `write8/write16/
write32` с соответствующими константами. Шаблоны инициализации VDP (DMA
length/source/destination, регистры `0x80..0x9F`) полезно сверять с
`knowledge/vdp-registers.md` и `knowledge/genesis-memory-map.md`.

## Расширение конвертера

1. Добавьте разбор мнемоники в `translateInstruction` (`services/extractor/src/core/m68k.ts`) и
   при необходимости — эффективный адрес/хелпер в шапку `generateTypeScript`.
2. Покройте инструкцию тестом в `tests/m68k.test.ts` (строка вывода r2,
   проверка фрагментов TS и синтаксиса через `typescript.transpileModule`).
3. Для новых режимов адресации расширьте `parseM68kOperand` и `eaExpression`;
   при изменении формата вывода r2 добавьте пример в тесты парсера.
4. Обновите `knowledge/m68k-to-ts.md` (и таблицу `knowledge/README.md`, если добавлен новый файл); описания этапов в `AGENTS.md`/`README.md` не ведутся.
