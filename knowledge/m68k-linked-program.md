# Линковка программы M68k: `m68k-linked-program` v1 (Этап 11.2)

Связывает ROM в единую программу для AOT-ядра: код (ROM и RAM), данные, jump-таблицы и косвенные вызовы с проверкой границ. Строится поверх `m68k-ir` v1 (`decodeM68kIrInstruction`, точная семантика флагов/тактов инструкций — `knowledge/m68k-ir.md`).

Модули `services/extractor/src/core/`:

- `m68k-linked-program.ts` — `linkM68kProgram(rom, options)` → `m68k-linked-program` v1: функции с IR-инструкциями, код-регионы, jump-таблицы, косвенные переходы с границами, сегменты данных, RAM-код; zod-схема, валидация/расчёт `contentHash`, JSON round-trip.
- `m68k-linked-core.ts` — `compileLinkedCore(rom, options)` → `linked-core` v1: linked-программа + общее TS/WASM-ядро (с проверками границ) + подписанный манифест (`linkedHash`, SHA-256/размеры артефактов, счётчики).
- Бэкенды: `emitM68kCoreTypeScript` / `emitM68kCoreWasm` (в `m68k-ts-backend.ts` / `m68k-wasm-backend.ts`) принимают общий вид программы (`M68kCoreProgram`) и `indirectChecks`; старые `emitM68kTypeScript`/`emitM68kWasm` делегируют им.

## CLI и AOT на сборке пака

```bash
node dist/index.js recompile <rom-path> --link [--no-ram-discovery] [--max-functions n] [--output <dir>]
```

- `--link` несовместим с позиционными `address`/`instruction-count` и `--from-code-map`; `--max-functions` по умолчанию 2048 (1..2048 в CLI); `--no-ram-discovery` отключает детерминированный прогон эмулятора для поиска кода в RAM; `--no-ram-discovery` допустим только с `--link`.
- Выходной каталог по умолчанию `workspace/extracted/<slug>/core/`, только внутри `workspace/extracted/` (path-guard + realpath). Пишутся `program.linked.json`, `program.linked.ts`, `program.linked.wasm`, `linked-core.json`.
- `extract-all` на этапе сборки пака также вызывает `compileLinkedCore` и пишет связанное ядро в `workspace/extracted/<game>/core/` (ошибка помечает пайплайн ошибкой, как AOT 11.1).

## Формат `m68k-linked-program` v1

```jsonc
{
  "schemaVersion": 1,
  "format": "m68k-linked-program",
  "generator": "ai-gen-reverser/m68k-linker",
  "generatorVersion": "0.1.0",
  "rom": { "size": 8192, "sha256": "..." },
  "entryAddress": 512,              // reset PC (или options.entryAddress), 24-битный адрес
  "initialSsp": 16777212,           // SSP из вектора 0 (fallback 0xFFFFFC на RAM-проверке)
  "vectors": [{ "index": 1, "name": "resetPC", "address": 512, "isCodeTarget": true }],
  "codeRegions": [{ "startAddress": 1024, "endAddress": 1036, "region": "rom" }],
  "functions": [
    {
      "id": "function:0x000200",
      "name": "sub_0200",
      "entryAddress": 512,
      "region": "rom",              // "rom" | "ram"
      "sources": ["reset", "vector", "call", "jump", "jump-table", "entry", "ram-trace", "ram-overlay"],
      "vectorIndices": [1],
      "endAddress": 538,
      "instructionCount": 9,
      "instructionHash": "<sha256 канонического JSON instructions>",
      "instructions": [ /* M68kIrInstruction[] из m68k-ir v1, отсортированы, без перекрытий */ ]
    }
  ],
  "jumpTables": [
    {
      "instructionAddress": 1030,   // инструкция, обнаружившая таблицу (индексированный доступ/JMP)
      "tableAddress": 1044,
      "entrySize": 4,               // 2 | 4
      "interpretation": "absolute32", // | "signed16-relative"
      "relativeBase": null,         // для signed16-relative — база (всегда tableAddress)
      "entryCount": 2,              // число слотов таблицы (с учётом нулевых слотов-заглушек)
      "entries": [                  // index строго возрастает; пропуски = нулевые слоты (только signed16-relative)
        { "index": 0, "rawValue": 1064, "targetAddress": 1064 },
        { "index": 1, "rawValue": 1072, "targetAddress": 1072 }
      ],
      "targets": [1064, 1072]       // уникальные, по возрастанию
    }
  ],
  "indirectSites": [
    {
      "instructionAddress": 1034,
      "mnemonic": "jmp",            // "jsr" | "jmp"
      "isCall": false,
      "check": "target-set",        // "target-set" (jump-таблица/цели в регистре) | "code-bounds"
      "bounds": [{ "startAddress": 1024, "endAddress": 1036 }],
      "resolvedTargets": [1064, 1072]
    }
  ],
  "dataSegments": [
    {
      "startAddress": 1044,
      "endAddress": 1060,
      "kind": "jump-table",         // "jump-table" | "referenced-data" | "mixed"
      "bytesBase64": "...",
      "sha256": "...",
      "references": [{ "instructionAddress": 1022, "kind": "jump-table" }]
    }
  ],
  "ramCode": { "mode": "emulate", "entryAddresses": [16711680] }, // none|emulate|overlays|emulate+overlays
  "warnings": [],
  "contentHash": "<sha256 канонического JSON без contentHash>"
}
```

Проверки `parseM68kLinkedProgram`/`validateM68kLinkedProgram`: `entryAddress` — чётный 24-битный адрес ≥ 2 и является границей инструкции внутри одной из функций (первая инструкция функции может быть ниже `entryAddress` из-за обратных ветвей); уникальные/отсортированные функции по `entryAddress`, инструкции без перекрытий и с корректным `nextAddress = address + byteLength`, `instructionCount`/`endAddress`/`instructionHash`; `codeRegions` отсортированы, не пересекаются, и каждый байтовый span инструкции целиком покрыт регионом; непересекающиеся `dataSegments` с совпадением `bytesBase64` и `sha256`; цели `jumpTables`/`indirectSites` внутри `codeRegions`, `tableAddress` чётен; `target-set` требует непустых `resolvedTargets`, `mixed` — оба вида ссылок; `entries[].index` строго возрастают и меньше `entryCount`, последний `index = entryCount - 1` (пропуски допустимы для нулевых слотов-заглушек); `ramCode.entryAddresses` соответствует RAM-функциям.

## Алгоритм линковки

1. **Точки входа.** Reset PC из вектора `0x4` (или `entryAddress`), 32 вектора MC68000 (код-цели с ненулевым словом и декодируемой инструкцией, `includeVectors` по умолчанию true), `extraEntryPoints`, цели call/jump/BSR, цели jump-таблиц, RAM-семена. Семена сортируются приоритетной очередью (детерминированный обход).
2. **Обход функций.** Из точки входа BFS по basic-блокам: fallthrough, Bcc/DBcc (`condition=0 BRA` — внутри функции, `condition=1 BSR` — вызов + fallthrough), `JMP absl/absw/pcdisp` — вызов при `isCall`, иначе tail-переход в отдельную функцию; `RTS/RTE/RTR/STOP/TRAP/ILLEGAL/line-a/line-f/unsupported` завершают блок. Адреса инструкций уникальны, принадлежат одной функции; вызов в уже занятую функцию не создаёт новую.
3. **Jump-таблицы.** Детекция только для индексированного EA (`indexed`/`pcindexed`) в двух случаях: сам `JMP/JSR` с индексированной целью либо загрузка указателя в A-регистр (`MOVE`/`MOVEA` с `moveAddress` и `dst: areg`, например `MOVEA.L (An,Dn.w),Am`); произвольные индексированные чтения данных таблицами не считаются (снижает ложные срабатывания). База: `LEA`/`MOVEA #imm/abs/pc-rel` отслеживаются в `constants` A-регистров (инвалидация при записи A-регистра, predec/postinc, LINK/UNLK, MOVEM, EXG и т.п.). `pcindexed` — база `pcBase + disp8`; `indexed` — константа `An + disp8`; нечётный `tableAddress` отклоняется. Формат входа: 4 байта (absolute32, `size=4` у загрузки указателя или long-индекс у JMP; допускаются ведущие невалидные слоты до 16 — таблицы указателей с индексацией от единицы, как `off_D37E` в Sonic 1, где слот 0 не используется и содержит мусор; фактические `index` и `entryCount` включают пропущенные ведущие слоты, поэтому диапазон данных таблицы не обрезается) либо 2 байта (signed16-relative с базой `tableAddress` — эффективный адрес индексированного pc-relative/регистрового EA уже указывает на таблицу; прежний fallback `entryAddress+2` убран, т.к. на таблицах вида `move.w (d8,pc,Dn.w),d0; jmp (d8,pc,Dn.w)` выбирал неверную базу). Эвристики остановки — как в `code-map` (нулевое/`0xFFFF` слово, неправдоподобный/неподдерживаемый код, лимит `maxJumpTableEntries`; дубли целей для `signed16-relative` допускаются до чистого конца таблицы — см. ниже). Для `signed16-relative` нулевые слоты-заглушки (пустые `case`, в т.ч. первый слот) пропускаются в `entries` с сохранением фактического `index`; такой расширенный скан принимается только при чистом конце (следующий слот совпал с целью — дальше код) и не для inline-цепочек `BRA`. При выборе `relativeBase` приоритет имеет чистый конец: база, на которой скан остановился чисто (следующий слот — код/цель), предпочитается базе с большей длиной, но без чистого конца; длина — лишь вторичный критерий среди чистых остановок. `entryCount` — число слотов таблицы (последний `index` + 1), поэтому диапазон данных/`dataSegments` включает и нулевые слоты. Цели таблицы добавляются в семена с источником `jump-table`.
4. **Косвенные вызовы.** Загруженная из таблицы цель в A-регистр (`MOVEA.L (An,Dn.w),Am`) запоминается в `targets`; `JMP/JSR (Am)`/`disp(Am)` получает `check: "target-set"` с `resolvedTargets` таблицы. Константный `An` даёт `check: "code-bounds"` и `resolvedTargets: [addr]`. Неразрешённый косвенный переход получает `check: "code-bounds"` с `bounds` = все `codeRegions` (проверка на попадание в исполняемые диапазоны). `JMP` без fallthrough, `JSR` продолжает fallthrough.
5. **Код в RAM.** Детерминированный прогон `runM68kEmulator` (`maxSteps` 100000 по умолчанию, `hardwareTrace` с покрытием и финальным снимком RAM; без записи снимка в артефакт) даёт адреса исполненных в RAM инструкций и образ RAM; они становятся soft-семенами (`ram-trace`), не разрывающими обход. Декодирование RAM-адреса возможно только при ненулевом первом слове инструкции в образе RAM. Явные `ramOverlays: [{ address, bytes }]` (адрес в `0xFF0000..0xFFFFFF`, чётный, байты чётной длины и с ненулевым первым словом инструкции) накладываются поверх и дают hard-семена (`ram-overlay`). Если цель перехода попадает внутрь уже декодированной инструкции или новая инструкция перекрывает декодированный код, адрес пропускается с warning (перекрытия не попадают в результат). Режим `ramCode.mode` — `none`/`emulate`/`overlays`/`emulate+overlays`.
6. **Данные.** Статические EA (`absw`/`absl`/`pcdisp`) вне кодовых диапазонов группируются в сегменты ROM (`bytesBase64` + `sha256`); ссылки на jump-таблицы помечаются `kind: "jump-table"` и не делают сегмент `mixed`. Сегменты сливаются при перекрытии/соприкосновении. `dataRegions` из `code-map` не используются — границы берутся из декодированных инструкций.

## Бэкенды и проверка границ

Связанная программа компилируется в один TS-модуль и один WASM-модуль (`M68kCoreProgram`: все инструкции функций, отсортированные по адресу, с общим `contentHash`). Диспетчер по `pc` маскирует адрес 24 битами (`pc & 0xFFFFFF`) — как шина Genesis/эмулятор; неизвестный адрес даёт `out-of-range`.

- Новый halt-код `indirect-bounds` (`M68K_WASM_STOP_REASONS[13]`, в TS — `stopReason: "indirect-bounds"`): нарушение проверки на сайте `indirectSites`.
- `target-set`: цель обязана входить в `resolvedTargets`; `code-bounds`: цель обязана попасть в один из `bounds` (`start <= t < end` и чётность учитывается существующей проверкой PC). Проверка выполняется **до** побочных эффектов `JSR` (адрес возврата не пишется в стек) и до изменения `PC`.
- Проверки передаются только при наличии `indirectChecks` (обычные окна 11.1 работают без изменений).

## `linked-core` v1 (манифест)

`compileLinkedCore` возвращает `{ linked, manifest, manifestJson, typescript, wasm, files }`; `files` — `program.linked.json`, `program.linked.ts`, `program.linked.wasm`. Манифест:

```jsonc
{
  "schemaVersion": 1,
  "format": "linked-core",
  "generator": "ai-gen-reverser/linked-core",
  "generatorVersion": "0.1.0",
  "rom": { "size": 8192, "sha256": "..." },
  "entryAddress": 512,
  "linkedHash": "<contentHash m68k-linked-program>",
  "counts": { "functions": 9, "instructions": 20, "codeRegions": 7, "jumpTables": 1, "indirectSites": 2, "dataSegments": 2, "ramFunctions": 0 },
  "files": {
    "linkedIr": { "file": "program.linked.json", "bytes": 12345, "sha256": "..." },
    "typescript": { "file": "program.linked.ts", "bytes": 54321, "sha256": "..." },
    "wasm": { "file": "program.linked.wasm", "bytes": 2345, "sha256": "..." }
  },
  "warnings": [],
  "contentHash": "..."
}
```

Проверки: `parseLinkedCoreManifest`/`parseLinkedCoreManifestJson`/`validateLinkedCoreManifest`/`computeLinkedCoreHash`/`stringifyLinkedCoreManifest`; отклоняются небезопасные/дублирующиеся пути, неверные размеры/хеши и `contentHash`. Детерминизм: одинаковые ROM и опции дают побайтно одинаковые linked JSON/TS/WASM/манифест.

## Ограничения 11.2

- Самомодифицирующийся код и изменение байтов RAM-кода после декодирования не отслеживаются линкером: связанное ядро исполняет IR, декодированный из финального RAM-образа прогона/оверлея. HLE-рантайм 11.4 при записи в `ramCodeRanges`, `out-of-range`, `indirect-bounds` и `unsupported-opcode` автоматически переключается на запасную динамическую интерпретацию (`M68kState`) и помечает адреса/диапазоны/причины (`fallback`, `warnings`) — см. `knowledge/m68k-equivalence.md`.
- RAM-код без предварительного оверлея обнаруживается только если до него дошёл детерминированный прогон эмулятора в пределах `discoverRamCode.maxSteps`/`maxFrames`; нулевое первое слово в RAM не считается кодом.
- Jump-таблицы распознаются эвристически по индексированному EA и константам A-регистров (как `code-map`): возможны ложные срабатывания на таблицах данных, похожих на код; константы A-регистров не распространяются через сложные ветвления/циклы (первый путь).
- Проверка `code-bounds` ограничена декодированными `codeRegions`; неразрешённые косвенные переходы в ещё не декодированный или самогенерируемый код дадут `indirect-bounds`/`out-of-range`.
- Косвенные переходы/JSR: `target-set` (jump-таблицы/цели в A-регистре) и `code-bounds` (константа/неизвестная цель) с halt `indirect-bounds` в TS/WASM; в HLE-рантайме 11.4 при необходимости включается динамический fallback. Исключения `TRAP`/`ILLEGAL`/`LINE-A`/`LINE-F` не обрывают статический обход (fallthrough, как после `STOP`): обработчик возвращается по `RTE` на следующую инструкцию/после сдвига PC. Авто-векторы `TRAP #n` (32..255) вне именованных системных векторов 0..31 подключаются через `extraEntryPoints`/вызовы либо исполняются fallback'ом. HLE-устройства, прерывания и fallback/эквивалентность — `knowledge/hle-genesis.md`, `knowledge/m68k-equivalence.md`; помещение артефакта `exact-core` v1 в `Base Pack` и карта функций с реализациями для диспетчера — `knowledge/exact-core-base-pack.md` (этап 11.5).

## Этап 12.6: указатели на функции (источник `pointer`)

- Новый источник точки входа `sources: [..., "pointer"]`: адрес, сохранённый в памяти как
  указатель на код, становится seed, если он в ROM, не разобран и линейный проход по
  инструкциям без unsupported/исключений доходит до терминатора (`isPlausiblePointerCode`).
  Граница кода требуется после RTS/RTE/RTR/JMP или безусловного BRA; для явно сохранённых
  4-байтово выровненных указателей (`MOVE.L #func,<mem>` / `LEA func` + `MOVE.L aN,<mem>`)
  граница не обязательна (перед функцией могут идти данные/выравнивание). Кандидаты также
  дают `PEA label(pc)` (адрес возврата для tail-jump трюка) и 32-битные таблицы указателей
  на функции, на которые ссылается статический EA-адрес (обычно `LEA table,aN`): читаются
  до 64 подряд идущих pointer-подобных long-слов (до первого не-адреса ROM), окончательный
  фильтр — тот же `isPlausiblePointerCode`. `LEA label(pc|abs),aN` также даёт кандидата в
  функции, если регистр `aN` встречается как цель косвенного `JMP/JSR (aN)` (диспетчер
  передаёт адрес хелпера через регистр в другую функцию); если поверх `LEA` регистр
  сдвигается константой (`ADDA`/`SUBA #imm,aN`), смещённый адрес тоже становится
  кандидатом (Kosinski в Sonic 1: `LEA $1502,a3; ADDA.W #$A,a3; ...; JMP (a3)` → вариант
  вывода `$150C`). `LEA` в регистры без косвенных переходов остаются обычными ссылками на
  данные. Кандидаты перебираются детерминированно (`pushSeed(candidate, "pointer")`).
- Inline-таблицы переходов (`JMP (d8(pc),Dn.w)` в цепочку `BRA.W`/`BRA.S`/`RTS`-заглушек
  сразу после инструкции) — это код, а не signed16-таблица данных: слоты-заглушки и
  следующий за ними default-обработчик декодируются как код и входят в `target-set`
  (например, Dune `0x6e78` → слоты `0x6e7c..`; `0x2e312` → `0x2e316..0x2e31e`;
  `0x2e18e` → `0x2e192..0x2e198`).
- На Dune это закрывает `indirect-bounds` на старте миссии: скомпилировано 1169 функций
  (было 777), в том числе хелперы `0x746c`/`0x7508`/`0x75b4`/`0x7652`, которые диспетчер
  `0x78d0` загружает через `LEA label(pc),a5` и вызывает через `JSR (a5)` в
  `0x771c`/`0x7774`/`0x7820`/`0x7878` (без них — halt `indirect-bounds` на PC `0x77ca` после
  показа базы в первой миссии); прогон доходит до интерфейса планеты и миссии без halt и без
  fallback; `fbUsed: false`. Позитивные и негативные случаи (граница кода/терминатор, данные,
  середина инструкции, отсутствие терминатора, inline-цепочки, таблицы указателей, LEA в
  регистр косвенного вызова и LEA в обычный регистр) покрыты `tests/m68k-linked-program.test.ts`.
