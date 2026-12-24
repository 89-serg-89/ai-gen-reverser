# Аудит шага 11.3: HLE-устройства и модель памяти/прерываний/таймеров; покадровая синхронизация

**Дата:** 2026-12-24
**База:** HEAD `26537dc` (этап 11.2), незакоммиченное рабочее дерево
**Дифф:** новые `services/extractor/src/core/hle-genesis.ts`, `services/extractor/src/core/m68k-hle-runtime.ts`, `knowledge/hle-genesis.md`, `tests/hle-genesis.test.ts`; изменённые `services/extractor/src/core/{m68k-linked-program.ts,m68k-ts-backend.ts,m68k-wasm-backend.ts}`, `src/index.ts`, `src/cli-commands.ts`, `tests/cli-recompile.test.ts`, `docs/{cli.md,history.md}`, `knowledge/{README.md,m68k-ir.md,m68k-linked-program.md}`, `AGENTS.md`, `README.md`, `ROADMAP.md`
**Гейты (перепроверены):** `npm test` — 898 passed / 14 skipped (73 passed files, 1 skipped); `npm run typecheck` — зелёный; `npm run docs:check` (включает `npm run build`) — зелёный, `docs/cli.md is up to date`; границы (`tests/boundaries.test.ts`) в составе `npm test` — зелёные.
**Дополнительная проверка на реальных ROM (локальные `workspace/roms/`):** `node dist/index.js recompile <Dune> --link --no-ram-discovery --run 1` и то же для Sonic — код 0, `HLE run: 1 frame(s), 11647 step(s), 127866 cycle(s), stop=frame-limit, halted=false, interrupts=0, region=ntsc`, `HLE state: pc=...`, печатаются предупреждения о приближённости; временные каталоги `workspace/extracted/audit-tmp*` после проверки удалены.
**Правовой контур:** новых зависимостей/пакета оракула/ROM-байтов/бинарников в diff нет; тестовые ROM в `tests/hle-genesis.test.ts` и `tests/cli-recompile.test.ts` — синтетические последовательности 68k-опкодов; `romdev-core-gpgx` в новых файлах не упоминается; артефакты прогона не пишутся, артефакты компиляции — только в `workspace/extracted/` (gitignored).

## Вердикт

Шаг 11.3 **готов к закрытию**: HLE-система Genesis (`GenesisHleSystem`: ROM/work RAM с зеркалами, VDP/звук/контроллеры, логируемые I/O-счётчики, `dmaRead16`), контроллер прерываний (`HleInterruptController` с маской SR/немаскируемым level 7 и requeue VDP), цикловые таймеры (`HleTimerController`, one-shot/periodic, детерминированный хронологический порядок) и исполнитель рекомпилированного TS/WASM-ядра (`runM68kHle`: доставка IRQ с кадром на стеке и переключением банков SSP/USP, `STOP`/пробуждение, `RTE`, покадровые `inputFrames`/`vdpFrames`, лимиты, журнал прерываний) реализованы аккуратно и покрыты 15 синтетическими тестами с проверкой эквивалентности TS и WASM, плюс CLI `recompile --link --run <frames> [--region ntsc|pal]` с валидацией флагов. Правовых нарушений и утечек ROM-данных в репозиторий нет. Найдены только P2/P3-замечания (поведение `tick` при большом `delta`, предохранитель `HleTimerController.advance`, мелкие вопросы документации/статистики) и пробелы тестов; P0/P1 не выявлено. Ограничения (отсутствие векторных исключений самим ядром, приближённые такты, сырые байты контроллеров) явно и достоверно задокументированы в `knowledge/hle-genesis.md` и согласованы с `ROADMAP.md`/`docs/history.md`/`docs/cli.md`.

## Сильные стороны

1. **Честная и явно ограниченная модель.** `hle-genesis.ts` не претендует на точность: цикловые таймеры и `tick` детерминированы, приближённость тактов и sample-based звука вынесена в `warnings` (`m68k-hle-runtime.ts:388-394`), CLI печатает те же предупреждения; утверждения документации проверяются по коду (включая `STOP`-fallthrough линкера и его эвристический риск — `knowledge/m68k-linked-program.md`).
2. **Корректная семантика прерываний и банков стека.** `HleInterruptController.acceptedLevel` (level 7 немаскируем, маска `(sr >> 8) & 7`), `acknowledge` по порядку поступления, requeue VDP после подтверждения и очистка источника чтением статуса; в рантайме — переключение user→SSP, 6-байтный кадр (SR+PC), автовектор `24+level`, 44 такта, а в TS/WASM-бэкендах `_writeSr`/`emitWriteSr` симметрично переключают `ssp`/`usp` для `MOVE/ORI/ANDI/EORI to SR`, `RTE`, `STOP` (проверено тестами user-режима и `RTE` на обоих бэкендах).
3. **TS/WASM-эквивалентность и изоляция.** Один IR/линкер, оба бэкенда дают одинаковые регистры/прерывания/шаги/такты на VBlank, таймерах, `STOP`, user-режиме и `initialRegisters`; HLE-модули браузерно-безопасны (без Node-builtins), живут только в `extractor/core`, границы монорепо не нарушены.
4. **Покадровая синхронизация и `STOP` без зависаний.** Лимиты `maxSteps/maxCycles/maxFrames` с явными `stopReason` (`step-limit`/`cycle-limit`/`frame-limit`/`stop`), усечение журнала `interrupts` с предупреждением, немедленный halt `STOP` при недоступных по маске источниках (`hasPossibleInterrupt`) и пробуждение по VBlank/таймеру; `inputFrames` применяется на границах кадров, `captureVdpFrames` снимает кадр при пересечении `activeHeight`.
5. **Документация и CLI в правильных местах.** `knowledge/hle-genesis.md` (+ индекс), `docs/history.md` (архив), `ROADMAP.md` (статус), `README.md` (пользовательская строка), `src/cli-commands.ts` → сгенерированный `docs/cli.md`; конфликты `--run`/`--region` с `--link`/`--from-code-map` валидируются и покрыты тестами.

## Проблемы

### P0

Нет.

### P1

Нет.

### P2

1. **`GenesisHleSystem.tick(delta)` пропускает снятие VDP-кадра, если один вызов пересекает активную высоту и границу кадра (или несколько кадров).**
   - **Файл/строки:** `services/extractor/src/core/hle-genesis.ts:889-903` (условие `this.vdp.frame === vdpFrameBefore && lineAfter >= activeHeight && lineBefore < activeHeight`), документировано как безусловное — `knowledge/hle-genesis.md:52`.
   - **Суть:** при `delta`, покрывающем переход через `activeHeight` и через линию 0 (т.е. `vdp.frame` успевает измениться), условие ложно и кадр не снимается; при `delta` на несколько кадров снимается ноль кадров, хотя `captureVdpFrames` их запросил. Через `runM68kHle`/CLI это сейчас недостижимо (там `tick` вызывается на такты одной инструкции или ≤ `lineWait`), но публичный API `tick(delta)` любой неотрицательный, и прямой вызов `machine.tick(300_000)` с `captureVdpFrames: [0, 1]` молча не даст кадров.
   - **Почему важно:** контракт «при пересечении активной высоты снимается кадр» нарушается на граничном входе; потребитель API (будущие 11.4/11.5, отладка) может получить пустой/неполный `capturedFrames` без предупреждения.
   - **Предложение:** разбивать `delta` в `tick` по границам кадров VDP (или идти по минимальному из `cyclesUntilNextFrame`/границы строки) и проверять пересечение `activeHeight` на каждом подшаге, либо снимать кадры в цикле по `vdp.frame`-диапазону; добавить тест с одним большим `tick` и `captureVdpFrames` на несколько кадров.

2. **`HleTimerController.advance(delta)` бросает исключение на валидном большом `delta` с короткопериодным таймером.**
   - **Файл/строки:** `services/extractor/src/core/hle-genesis.ts:363-370` (`if (++guard > 1_000_000) throw ...`), документация `knowledge/hle-genesis.md:47` не упоминает лимит.
   - **Суть:** `advance(2_000_000, cb)` с periodic-таймером `periodCycles: 1` (или несколькими таймерами) падает с `timer advance exceeded safety limit`, хотя `delta` — корректное неотрицательное целое; предохранитель считает итерации цикла, а не число событий, и для `periodCycles: 1` эквивалентен неявному максимуму ~1e6 тактов, противоречащему контракту параметра.
   - **Почему важно:** API таймеров — самостоятельный экспортируемый контракт (`HleTimerController`), ошибка на валидном входе не задокументирована; потребитель может ожидать детерминированного результата и получить исключение.
   - **Предложение:** либо ограничить число срабатываний/зафиксировать лимит в схеме/доке с явной ошибкой валидации, либо переписать `advance` шагом по числу событий без порога на такты (например, обрабатывать `Math.floor(remaining / period)` пачками с ограничением на размер `events`), и покрыть тестом `periodCycles: 1` на большом `delta`.

3. **Статистика `HleInterruptController.stats().byLevel` считает повторные повышения/перезапросы как новые запросы и не задокументирована как счётчик событий, а не число источников.**
   - **Файл/строки:** `services/extractor/src/core/hle-genesis.ts:177-188`, `:822-828` (requeue VDP), `knowledge/hle-genesis.md:36`.
   - **Суть:** при `request("vdp", 4)` затем `request("vdp", 6)` `byLevel[4]` и `byLevel[6]` оба увеличиваются, а после подтверждения и requeue `byLevel[4]` увеличивается ещё раз; `requests` также включает перезапросы. Читатель `stats()` может принять `byLevel` за текущее распределение ожидающих источников (в то время как это накопительные события).
   - **Почему важно:** диагностика/отчёты (`summary().interrupts`) используются для сверки поведения; неоднозначная семантика полей ведёт к неверным выводам в отчётах 11.4.
   - **Предложение:** явно описать семантику `byLevel`/`requests` в `knowledge/hle-genesis.md` (накопительные события запросов, включая requeue/повышение) или считать `byLevel` только по фактическим изменениям состояния (`existing` upgrade не учитывать отдельно, а учитывать новое значение), добавить тест на повышение и requeue.

### P3

- `tests/hle-genesis.test.ts:505` — название теста «memory-mapped program initialization, initialRAM and sentinel return», но проверяется `initialMemory` (переименовать, чтобы не сбивать).
- `services/extractor/src/core/hle-genesis.ts:706,738,741` — байтовая запись в VDP-порт дублирует байт в слово (`(v << 8) | v`), а байтовое чтение возвращает старшую/младшую половину прочитанного слова; это приближение не описано в `knowledge/hle-genesis.md` (стоит явно указать, что VDP-порт трактуется как 16-битный, байтовые обращения — эвристика).
- `services/extractor/src/core/m68k-hle-runtime.ts:388` — `halted` true также для `stopReason: "returned"` (штатный возврат по сентинелу); семантика `halted` в доке не зафиксирована (уточнить «останов не по лимиту», либо различать `returned`).
- `services/extractor/src/core/hle-genesis.ts:650-651` — при `workRamMirror: false` и `read16` по адресу `0xE00000` чтение уходит в побайтовый `read8` и логируется как I/O-чтение (`ioReads`), хотя адрес — незамапленное пространство; поведение безвредно, но стоит зафиксировать/покрыть тестом (сейчас `ioReads` проверяется только на валидных устройствах).
- `services/extractor/src/core/hle-genesis.ts:855-859` — `inputFrames` принимает номера `controller1..3` без валидации (`& 0xff`), а `captureVdpFrames` валидируется; для симметрии и предсказуемости ошибок стоит валидировать или явно документировать маскирование.

## Пробелы тестов

- **Прямой API `tick` с большим `delta`:** нет теста на пересечение `activeHeight` и границы кадра (или нескольких кадров) в одном вызове — случай P2-1; нет теста на `captureVdpFrames` с несуществующим/повторяющимся номером и на дедупликацию кадров.
- **`HleTimerController`:** не покрыты `delayCycles: 0` (срабатывание при `advance(delta>0)` и `advance(0)`), `periodCycles: 1` на большом `delta` (случай P2-2), `delayCycles > periodCycles`, повторный `schedule` с тем же `id` (ошибка), `cancel` неизвестного `id` (проверено лишь частично), кастомный `source`, `source: ""` (ошибка), `delta < 0`/дробный `delta`, `hasActive(predicate)` с фильтром и `list()` для one-shot + periodic вместе.
- **`HleInterruptController`:** нет тестов на `clearAll()`, на семантику `byLevel` при повышении уровня/requeue (случай P2-3), на `pending()` с разными уровнями и одинаковым `order` после обновления уровня, на `acceptedLevel` при масках 0..7×level 1..7 (сейчас выборочно), на `stats().pending` после `clear`/`acknowledge`.
- **`hasPossibleInterrupt`:** не проверены по отдельности включённый только HInt, только VInt, активный, но маскированный таймер, и pending-запрос, принимаемый при данной маске; STOP-тесты покрывают только «нет источников» и «VBlank/таймер принимаются».
- **Память/устройства:** нет тестов на `dmaRead16`/`DMA` через `vdp.readBus16` (ROM/RAM источники и невалидный источник → 0), `read32`/`write32` через границу `0xFFFFFF` (обёртка маски), `write8`/`write32` в ROM (счётчик `romWrites` проверен только для `write16`), `writeInitial` в не-RAM адрес (должен игнорироваться), `read8` VDP data/control/status/HV и `write8` в VDP, `ioWrites` агрегирование `count`, незамапленное чтение при `workRamMirror: false` (P3).
- **Прерывания/рантайм:** нет тестов на `entryPoint` (переопределение reset PC), `initialRegisters` для `d0..d7`/`a0..a6`/`ssp` при supervisor-режиме, `maxInterruptRecords: 0`, `maxFrames`/`maxCycles` в комбинации с `STOP` и таймером, прерывания из user-режима с переключением на SSP при нечётном SP (address-error halt), остановку ядра на `TRAP`/`ILLEGAL`/`unsupported-opcode` внутри `runM68kHle` (ожидается halt и `stopAddress`), `captureAudio: true` (предупреждение), `vdpFrames` при PAL для нескольких кадров с проверкой номеров кадров.
- **Бэкенды SR/банков:** не покрыты `ORI/ANDI/EORI to SR` и `MOVE to SR` из памяти с переключением user/supervisor в TS и WASM (сейчас только `MOVE #imm,SR`, `STOP`, `RTE`), а также сверка TS/WASM для этих инструкций с `runM68kEmulator`.
- **CLI/`extract-all`:** нет тестов на верхнюю границу `--run 600`, `--run` без значения/нечисловой, `--region` без `--link`/с `--link` без `--run` (последний есть), `--run` с `--from-code-map`/позиционными аргументами, фактическое создание `linked-core.json`/`program.linked.*` при `--run` и отсутствие файлов прогона в `workspace/extracted/` (проверяется только stdout); нет smoke-теста `--run` на реальном ROM или `skipIf`-фикстуре с VBlank-обработчиком, где `interrupts > 0`.
- **Реальные ROM:** нет `skipIf`-smoke на локальных Dune/Sonic для `recompile --link --run 1`, который поймал бы регрессии линкера/рантайма на настоящем коде (вручную в этом аудите оба ROM прошли с кодом 0).

## Правовые инварианты

- В рабочем дереве нет новых бинарных файлов, ROM-дампов, base64-фрагментов ROM или производных ассетов; тесты используют только синтетические массивы/опкоды.
- `romdev-core-gpgx` и Genesis Plus GX в новых/изменённых файлах не упоминаются и не добавляются в `package.json`/`package-lock.json`/`Dockerfile`; dev-only оракул остаётся в `services/extractor/src/oracle/` и gitignored `workspace/oracle/`.
- Генерируемые артефакты (`linked-core.json`, `program.linked.*`) пишутся только в `workspace/extracted/` через path-guard; `--run` файлов не создаёт; временные каталоги проверки удалены.
- Тексты документации (`knowledge/hle-genesis.md`, `docs/history.md`, `docs/cli.md`) оригинальные, без копирования сторонних материалов; границы/лицензии закреплены существующими `tests/boundaries.test.ts` (зелёные).
