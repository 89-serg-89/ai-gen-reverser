# Аудит шага 11.2: линковка всей программы M68k (код, данные, код в RAM, jump-таблицы, косвенные вызовы с проверкой границ)

**Дата:** 2026-12-24
**База:** HEAD `71d2b6c` (этап 11.1), незакоммиченное рабочее дерево
**Дифф:** `services/extractor/src/core/{m68k-linked-program.ts,m68k-linked-core.ts,m68k-ir.ts,m68k-ts-backend.ts,m68k-wasm-backend.ts}`, `src/index.ts`, `src/cli-commands.ts`, `docs/cli.md`, `docs/history.md`, `knowledge/{m68k-linked-program.md,m68k-ir.md,README.md}`, `AGENTS.md`, `README.md`, `ROADMAP.md`, `tests/m68k-linked-program.test.ts`, `tests/cli-recompile.test.ts`
**Гейты (перепроверены):** `npm test` — 878 passed / 14 skipped (73 файла, 1 skipped); `npm run typecheck` — зелёный; `npm run build` — зелёный; `npm run docs:check` — «docs/cli.md is up to date»; границы/`tests/boundaries.test.ts` в составе `npm test` — зелёные.
**Дополнительная проверка по реальным ROM (локальные `workspace/roms/`):** `linkM68kProgram` на Dune (1 МиБ) падает `M68kLinkedProgramValidationError` (29 issues), на Sonic (512 КиБ) — 4 issues; `node dist/index.js recompile <Dune> --link` завершается кодом 1. Подробности — P0-1.
**Правовой контур:** новых зависимостей/пакета оракула/ROM-байтов в git-файлах нет; `bytesBase64`-сегменты ROM появляются только в локальных артефактах `workspace/extracted/<game>/core/` (gitignored); тесты используют синтетическую фикстуру.

## Вердикт

Шаг 11.2 **нельзя закрывать в текущем виде**: синтетические тесты зелёные и API/валидация/бэкенды спроектированы аккуратно, но на обоих доступных реальных ROM (Dune и Sonic) `linkM68kProgram` строит программу, которую сам же отвергает собственной валидацией (`first instruction must start at entryAddress`, `instruction ranges overlap`, `tableAddress must be even`), из-за чего `recompile --link` и `extract-all` на реальном ROM завершаются ошибкой (P0). После устранения P0 остаётся P1 по эвристике jump-таблиц (на Dune 126 «таблиц», 19 из них с нечётным адресом, порождают ложные функции и риск ложных `indirect-bounds` в рантайме), а также перечень P2/P3 и существенные пробелы тестов (реальные ROM, signed16-таблицы, перекрытия, truncation-лимиты). Правовых нарушений и утечек ROM-данных в репозиторий нет.

## Сильные стороны

1. **Целостный контракт `m68k-linked-program` v1.** Строгая zod-схема (`.strict()`), `contentHash` через `canonicalJson`/SHA-256, round-trip `parse*`/`stringify*`, классы ошибок, детерминированный обход seeds через min-heap без локаль-зависимых сортировок; то же для манифеста `linked-core` v1 с SHA-256/размерами TS/JSON/WASM и `linkedHash`.
2. **Код в RAM и косвенные вызовы сделаны по существу.** Явные `ramOverlays` с валидацией адреса/длины/ненулевого первого слова, детерминированный probe `runM68kEmulator` (`hardwareTrace`: покрытие + финальный снимок RAM) как soft-семена, разделение hard/soft seeds, `ramCode.mode` из 4 состояний; в бэкендах проверка выполняется до побочных эффектов `JSR` (адрес возврата не пишется) и до записи PC, PC маскируется 24 битами, добавлен `indirect-bounds` (`M68K_WASM_STOP_REASONS[13]`), подтверждено пинами тестов.
3. **Общий вид программы для бэкендов.** `M68kCoreProgram` + `M68kCoreIndirectCheck`, `IrDecoder` через абстрактный `M68kIrByteReader` и экспортированный `decodeM68kIrInstruction`; старые `emitM68kTypeScript`/`emitM68kWasm` делегируют новым функциям без ломки ABI 11.1 (TS/WASM-сверка с `runM68kEmulator` в тестах).
4. **Path-guard и границы монорепо.** Запись `program.linked.*`/`linked-core.json` только через `resolveExtractedOutputPath` и realpath-проверку в `writeLinkedCoreAot`; новые модули только в `extractor/core` (ROM/эмулятор/линковка — Extractor), импортов Node-builtins в браузерные пакеты нет.
5. **Документация и правовой контур.** `knowledge/m68k-linked-program.md` (+ строка в индексе), `docs/history.md`, `ROADMAP.md`, `README.md`, `AGENTS.md` обновлены в правильных местах; `docs/cli.md` сгенерирован и проходит `docs:check`; в тестах/доках только синтетические адреса; производные ROM-байты — лишь локально в `workspace/extracted/`.

## Проблемы

### P0

1. **`linkM68kProgram` на реальных ROM создаёт самопротиворечивый результат и падает на собственной валидации — CLI `recompile --link` и `extract-all` не работают на реальных играх.**
   - **Файлы/строки:** построение — `services/extractor/src/core/m68k-linked-program.ts:433-435`, `:1338-1442`, `:1481-1497`, `:955-965`, `:1403-1419`, `:1620-1633`; валидация — `:433-435`, `:483-489`, `:504-509`, `:518`; CLI — `src/index.ts:1078-1087`, `:3313-3320`.
   - **Суть (воспроизведено локально):**
     - Dune (`Dune - The Battle for Arrakis (USA).gen`, 1 МиБ): `recompile --link` → exit 1, `M68kLinkedProgramValidationError` с 29 issues: 9× `functions[N].instructions[0].address: first instruction must start at entryAddress`, 1× `instruction ranges overlap at 0xd00`, 19× `jumpTables[N].tableAddress: tableAddress must be even` (все на `0x4aa27`).
     - Sonic (`Sonic The Hedgehog (USA, Europe).gen`, 512 КиБ): 4 issues — 3× `first instruction must start at entryAddress`, 1× `instruction ranges overlap at 0x1191e`.
     - Три независимые причины в самом линкере:
       1. **Валидатор требует, чтобы `instructions[0].address === entryAddress`, а обход законно декодирует адреса ниже точки входа** (обратная ветвь/цикл из функции: например, Dune fn `0x8c0` начинает с `0x87c`; fn `0x1453a` — с `0xc708`), затем инструкции сортируются по адресу (`:1637`), и `instructions[0]` перестаёт быть entry. Документ `knowledge/m68k-linked-program.md:86` закрепляет это же неверное условие.
       2. **Перекрытия инструкций не отслеживаются:** `owner`/`decodedByAddress`/`queuedInFn` ключуются только по адресу начала инструкции (`:1328-1329`, `:1338-1342`, `:1387-1401`, `:1426-1441`). Hard-seed или ветвь/fallthrough в середину уже декодированной многобайтной инструкции (Dune: fn `0xcd8` декодирует `0xcfe` длиной 6 байт до `0xd04`, fn `0xd00` декодирует `0xd00`) не отсекается, а валидатор `:483-489` затем отвергает результат.
       3. **`jumpTableAddressForEa` допускает нечётный адрес таблицы** (`pcindexed` с нечётным `disp8`, `indexed` с нечётной константой A-регистра; `:955-965`), `recordJumpTable` записывает её без проверки (`:1604-1618`), а валидатор `:518` требует чётность. На Dune таких 19 из 126.
   - **Почему важно:** заявленный результат шага («линковка всей программы») не достигается ни на одном реальном ROM; `extract-all` на Dune теперь выставляет `failed = true` и завершается кодом 1 (`src/index.ts:3390-3392`), то есть шаг регрессирует существующий маршрут извлечения.
   - **Предложение фикса:**
     - В валидаторе заменить проверку «первая инструкция = entry» на «в инструкциях функции есть инструкция с `address === fn.entryAddress`» (и обновить `knowledge/m68k-linked-program.md:86`), либо ограничить обход вниз границей функции, если это осознанное решение (первое корректнее для циклов/общих хвостов).
     - Ввести единый реестр занятых байтовых интервалов (по функциям и глобально) и при попытке декодировать инструкцию по адресу, попадающему внутрь уже декодированной инструкции, не декодировать её, а выдавать `warnOnce("overlap:<addr>", ...)` и завершать ветвь; hard-seed внутри чужой инструкции — предупреждение и пропуск seed. После обхода проверять перекрытия как внутренний инвариант, но не допускать их генерацией.
     - В `jumpTableAddressForEa`/`resolveTableForEa` отклонять нечётные `tableAddress`/`relativeBase` (или выравнивать только если это подтверждено форматом) с предупреждением; в `extractJumpTable` не читать таблицу поверх `codeRegions`.
     - Добавить тесты-фикстуры на все три случая (см. «Пробелы тестов») и опциональный Dune/Sonic smoke под `skipIf` наличия ROM.

### P1

1. **Эвристика jump-таблиц даёт много ложных срабатываний и ложные `target-set` проверки на реальном коде.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-program.ts:1403-1419`, `:1456-1469`, `:1515-1549`.
   - **Суть:** любой индексированный EA (`indexed`/`pcindexed`) с «правдоподобными» целями трактуется как jump-таблица: на Dune это 126 таблиц, 284 data-сегмента, из них 19 таблиц с нечётным адресом (`0x4aa27` от разных инструкций с разными базами), а также ложные цели порождают функции с точками входа/переходами, уходящими далеко назад (например, запись `0x1453a` с первой инструкцией `0xc708` и лишь 62 инструкциями). Для мнимых `JMP/JSR` через такие таблицы в `indirectSites` пишется `check: "target-set"` с узким списком `resolvedTargets`, что на реальном исполнении грозит ложным halt `indirect-bounds` (или наоборот декодированием данных как кода).
   - **Почему важно:** даже после фикса P0 качество связной программы на реальных играх будет низким, а проверка границ может блокировать легальные косвенные переходы; объём JSON Dune — ~10 МБ (39 125 инструкций, 1064 функции), TS ~11 МБ, WASM ~3.5 МБ при бюджетах ещё не определённых 11.5.
   - **Предложение:** ужесточить эвристику: требовать чётный `tableAddress`, не пересекать `codeRegions` и уже декодированные инструкции, отбрасывать таблицы с `entryCount` меньше порога/несовпадающим форматом (например, только `move.l/lea` + `jmp (Am)`/`jsr (Am)` как потребитель), ограничивать число таблиц и писать `warnings`; для `target-set` дополнительно не сужать `JMP (Am)` без подтверждённой таблицы (оставлять `code-bounds`), либо помечать такие сайты в warning. Задокументировать уровни доверия.

### P2

1. **Валидация связанной программы не проверяет конец span внутри `codeRegions`, чётность/регион `entryAddress` и наличие entry-инструкции.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-program.ts:403-405`, `:433-435`, `:502-509`.
   - **Суть:** `covers(span.start)` проверяется только для начала инструкции (`:504-506`), поэтому подменённая программа, где инструкция выходит за `endAddress` региона, пройдёт валидацию (при этом первое слово и содержимое `instructionHash` уже проверены). `entryAddress` может быть нечётным или > 24 бит (схема `u32Schema`, `:321`), тогда как рантайм маскирует PC 24 битами и ожидает чётный адрес; `collectLinkedIssues` не проверяет наличие инструкции именно на `entryAddress` внутри соответствующей функции.
   - **Почему важно:** публичный `parseM68kLinkedProgram`/`validateM68kLinkedProgram` — единственный контракт доверия для локальных/внешних артефактов; пробелы дают «валидную» программу с расходящимися с рантаймом адресами.
   - **Предложение:** проверять `span.end <= region.endAddress` (и регион по `span.start`), `entryAddress` чётный и ≤ `0xffffff`, наличие инструкции по `entryAddress` в функции с этим `entryAddress`; добавить негативные тесты.

2. **`resolvedTargets` для `code-bounds` и `bounds` для `target-set` — мёртвые/дублирующие поля, раздувают JSON и противоречат семантике.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-program.ts:1551-1560`, `:1655-1666`; `services/extractor/src/core/m68k-ts-backend.ts:551-563`; `services/extractor/src/core/m68k-wasm-backend.ts:416-447`.
   - **Суть:** `code-bounds`-сайт с константной целью пишет `resolvedTargets: [constantTarget]`, но оба бэкенда при `check === "code-bounds"` игнорируют `resolvedTargets` и проверяют только `bounds` (то есть любой адрес в любом `codeRegion`), хотя константная цель известна точно. Наоборот, `target-set`-сайты заполняются полным списком всех `codeRegions` в `bounds`, который бэкенды для `target-set` не используют. На Dune это 6071 сравнений и лишние мегабайты в `program.linked.json`.
   - **Почему важно:** контракт `indirectSites` неоднозначен для потребителей (11.3/11.5/диспетчер), а проверка границ слабее, чем позволяет статический анализ.
   - **Предложение:** либо для константной цели использовать `check: "target-set"` с `resolvedTargets: [addr]` (и пустым `bounds`), либо унифицировать проверку: `code-bounds` проверяет `bounds`, `target-set` — `resolvedTargets`; заполнять `bounds` только для `code-bounds` (схему допускать пустые `bounds` для `target-set` и пустые `resolvedTargets` для `code-bounds`).

3. **`M68kLinkRamOverlay.sourceAddress` валидируется, но нигде не используется и не сохраняется.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-program.ts:160-161`, `:1192-1222`.
   - **Суть:** опция описана как «для трассировки происхождения», проверяется на диапазон, но не попадает ни в `functions.sources`, ни в `ramCode`, ни в предупреждения — фактически молча игнорируется.
   - **Предложение:** либо сохранять происхождение (например, поле/источник `ram-overlay:0x...` или в `warnings`/`ramCode`), либо убрать поле из API и документации; добавить тест.

4. **Нарушен контракт ошибок `compileLinkedCore`.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-core.ts:192-195`.
   - **Суть:** `compileLinkedCore` объявляет `LinkedCoreError`, но пустую/битую ROM и неверные опции пробрасывает как `M68kLinkerError` из `linkM68kProgram` (не наследник `LinkedCoreError`); потребитель, ловящий `LinkedCoreError`, их пропустит, а `LinkedCoreValidationError` тоже наследует `LinkedCoreError`, но не `M68kLinkerError`.
   - **Предложение:** оборачивать ошибки `linkM68kProgram` в `LinkedCoreError` (с `cause`) либо ввести общий базовый класс/документировать иерархию; покрыть тестом.

5. **Рассинхрон лимитов: `jumpTables` в схеме ограничен `MAX_LINK_FUNCTIONS * 4`, а линкер не ограничивает число записываемых таблиц.**
   - **Файлы/строки:** `services/extractor/src/core/m68k-linked-program.ts:30`, `:326`, `:1604-1618`.
   - **Суть:** при большом числе уникальных таблиц (ложные срабатывания индексированных EA) `linkM68kProgram` дойдёт до конца и упадёт на `validateM68kLinkedProgram` из-за схемы вместо предупреждения/обрезки; аналогично `indirectSites`/`dataSegments` ограничены `MAX_LINK_INSTRUCTIONS` (1 млн), а таблицы — 65 536 при `maxInstructions` до 1 млн.
   - **Предложение:** ограничивать число таблиц/сайтов/сегментов в линкере с `warnOnce` и согласовать константы схемы с лимитами линкера; тест на лимит.

6. **CLI-диапазон `--max-functions` (1..1024) не позволяет запросить умолчание линкера 2048.**
   - **Файлы/строки:** `src/index.ts:1059-1065`, `:1082-1085`, `services/extractor/src/core/m68k-linked-program.ts:25-26`; `knowledge/m68k-linked-program.md:17`.
   - **Суть:** в `--link` без флага действует 2048, но явно указать `--max-functions 2048` нельзя (ошибка валидации 1..1024); в обычном `recompile` default 16. Для связной программы лимит 1024 на реальных ROM мал (Dune — 1064 функции, обрезка срабатывает), а документация лишь констатирует странность.
   - **Предложение:** для `--link` использовать диапазон до `MAX_LINK_FUNCTIONS` (16384) или общий валидатор, либо снизить дефолт линкера до 1024 и явно описать; тест на границы.

### P3

- `services/extractor/src/core/m68k-linked-program.ts:1786-1788` — пустой `if (ramMode === "emulate" && ramEntryAddresses.length === 0) {}`: на Dune/Sonic `ramCode.mode` остаётся `"emulate"` при 0 RAM-функций; либо зафиксировать это в `knowledge/m68k-linked-program.md`, либо удалить мёртвый блок/переводить в `none` (но тогда теряется факт прогона).
- `services/extractor/src/core/m68k-linked-core.ts:176-188` + `m68k-ts-backend.ts:435-436`: в шапку TS-модуля попадает `format/generator` связанной программы (`m68k-linked-program`/`m68k-linker`), а не генератора ядра (`m68k-ir`/TS-бэкенда); шапка вводит в заблуждение.
- `services/extractor/src/core/m68k-linked-core.ts:140`: `entryAddress` манифеста допускает `0..0xffffffff`, хотя связанная программа 24-битная (как и `m68k-linked-program.ts:321`); стоит ограничить `0xffffff` (совместно с P2-1).
- `services/extractor/src/core/m68k-linked-program.ts:1005`: `maxCoverageAddresses: 100_000` зашито константой и дублируется в тексте предупреждения `:1183`; вынести в константу/опцию.
- `src/cli-commands.ts:345` / `knowledge/m68k-linked-program.md:17`: `--max-functions` «по умолчанию 2048 (1..1024 в CLI)» — после исправления P2-6 синхронизировать; `AGENTS.md:32` упоминает только `recompile [--link]`, без `--no-ram-discovery` (мелкая неполнота карты команд).
- Длинные строки/большие условия `indirectCheckCondition` (`m68k-ts-backend.ts:551-563`) и `emitIndirectCheck` (`m68k-wasm-backend.ts:419-452`) для больших `resolvedTargets`/`bounds` линейно разворачиваются в код (на Dune 6071 сравнений, TS 11.3 МБ, WASM 3.5 МБ); для 11.5 стоит заложить бюджеты/циклы по таблице в данных, а не в коде.

## Пробелы тестов

- **Реальные ROM как интеграционный smoke:** нет теста (`skipIf` наличия `workspace/roms/dune/...` и `sonic/...`), который вызывает `linkM68kProgram` + `compileLinkedCore` и проверял бы валидность результата на реальных играх; именно он поймал бы P0 (в CI — синтетическая фикстура `0x2000`, где ни одна из трёх причин не воспроизводится).
- **Обратная ветвь ниже точки входа:** нет фикстуры, где функция, стартовавшая по seed/jump-table/call, содержит `Bcc/BRA/JMP` на адрес меньше `entryAddress`, и теста, что валидация/линковка это принимают.
- **Перекрытие инструкций:** нет фикстуры с ветвью/seed в середину многобайтной инструкции (внутри одной функции и через hard-seed другой функции), с проверкой предупреждения и отсутствия перекрытия инструкций в результате.
- **Нечёткие jump-таблицы:** нет теста на `pcindexed` с нечётным `disp8`, `indexed` с нечётной базой, таблицу поверх `codeRegions`/данных и ложную таблицу от обычного индексированного `move.w/l (An,Dn.w),Dm` (не `JMP/JSR`); нет проверки, что такие таблицы отбрасываются с предупреждением.
- **`signed16-relative` jump-таблицы не покрыты вовсе:** ни одного теста на `entrySize: 2`, `relativeBase` = `tableAddress` и `entryAddress + 2`, терминаторы `0x0000`/`0xFFFF`, дедупликацию целей, выбор лучшей базы, `maxJumpTableEntries`.
- **Косвенные переходы:** не покрыт `code-bounds` для `JMP` (тест проверяет только `JSR`), неразрешённый косвенный сайт с пустыми `resolvedTargets`, легальная цель в `codeRegions` для `code-bounds` по `bounds` (а не по `resolvedTargets`), и проверка, что при нарушении не меняются `PC` и стек для `JMP`.
- **Лимиты и опции линкера:** `maxFunctions`/`maxInstructions` truncation-warnings, `maxJumpTableEntries`, `extraEntryPoints` (валидные/невалидные/нечётные), `includeVectors: false`, явный `entryAddress`, `discoverRamCode` как объект (`maxSteps`/`maxCycles`/`maxFrames` и ошибки диапазонов), `ramOverlays` с `sourceAddress` (и что он реально сохраняется), режим `emulate+overlays`, переполнение RAM-оверлея (`offset + len > 0x10000`), RAM-адрес на границе `0xFFFFFF`, `ramOverlays` не-массив/не объект, `entryAddress` вне ROM/RAM, `unsupported`/нечётные seed-адреса.
- **Валидация `m68k-linked-program`:** нет негативных тестов на несортированные/дублирующие функции и id, перекрывающиеся инструкции, несовпадение `entryAddress`/`instructionHash`/`endAddress`, цели таблиц/сайтов вне `codeRegions`, несортированные/дублирующие `targets`/`references`, `mixed` без обоих видов ссылок, битый base64/несовпадение `sha256`, `ramCode` с «лишними»/недостающими RAM-функциями, `codeRegions` вне покрытия инструкций, выход инструкции за конец региона (P2-1), `contentHash`/лимиты `warnings`.
- **Валидация `linked-core`:** нет тестов на дублирующиеся/абсолютные/`..`/с обратным слэшем пути (кроме одного `../evil.wasm`), нулевые/огромные `bytes`, несовпадение `counts.instructions < functions` и `ramFunctions > functions`, неверный `linkedHash`/`contentHash`, `LinkedCoreError` для не-`Uint8Array` и ошибки опций линковки (P2-4), детерминизм артефактов на повторном вызове (сейчас только `compiled.manifest` round-trip).
- **CLI/`extract-all`:** нет теста на `--link` с включённым по умолчанию RAM-discovery (на фикстуре с RAM-кодом), на валидный `--output extracted/...`, на `--link --max-functions`, на symlink-escape выходного каталога и default output; нет теста, что `extract-all` реально пишет `linked-core.json`/`program.linked.*` в `extracted/<game>/core/` и корректно обрабатывает сбой линковки (флаг `failed`/exit 1).
- **Правовой контракт артефактов:** нет теста, что `linked-core.json` и вывод CLI не содержат байтов ROM/`bytesBase64` (сегменты только в `program.linked.json` локально) и что запись возможна только в `workspace/extracted/` (частично покрыто escape-тестом `roms/evil`).
- **Перф/бюджеты:** нет теста на предсказуемые размеры артефактов/время линковки для пороговых ROM (хотя бы синтетики с сотнями функций и таблиц), чтобы перекрытия/размеры ловились до 11.5.
