# Аудит Этапа 9.3 (VDP) — ai-gen-reverser

- **Дата:** 2026-12-23 09:50
- **HEAD:** `952c7d8` («этап 9.2»); аудит **рабочего дерева** относительно HEAD: новые `services/extractor/src/core/vdp.ts`, `tests/vdp.test.ts`; изменены `services/extractor/src/core/m68k-emulator.ts`, `services/extractor/src/tools/emulator-state-tool.ts`, `services/extractor/src/index.ts`, `src/index.ts`, `knowledge/emulator.md`, `knowledge/vdp-registers.md`, `AGENTS.md`, `README.md`, `ROADMAP.md`. Всё ещё не закоммичено.
- **Проверки:**
  - `npm run typecheck` — чисто;
  - `npm test` — **58 файлов passed / 1 skipped (59)**, **722 теста passed / 14 skipped (736)** (скипы — r2/ROM/golden/стандартный набор, как в CI);
  - `npm run build` — чисто.
- **Юридическая проверка git:** `git status --short` содержит только код/тесты/документацию; новых ROM/PNG/VRAM-дампов/байтов ассетов нет. `tests/vdp.test.ts` использует только синтетический `buildLoopRom()`/синтетические тайлы/палитры; реальные Dune/Sonic упоминаются только в документации как локальные ручные прогоны. `workspace/extracted/`, `workspace/roms/`, `workspace/oracle/`, `workspace/test-suites/` игнорируются git и в индекс не попали. Оракул (`romdev-core-gpgx`) в `package.json`/`package-lock.json`/`Dockerfile`/`dist` не появился; новый `vdp.ts` — самостоятельная реализация без импортов Node/оракула.

## Вердикт

**Этап 9.3 в целом реализован и соответствует философии проекта:** VDP-ядро находится в Extractor (`services/extractor/src/core/vdp.ts`), браузерно-безопасно (без Node-builtins), детерминировано и подключено к `GenesisMemory`/`runM68kEmulator`/`EmulatorStateTool`/CLI `render-vdp`; границы импортов и path-guard соблюдены, тесты синтетические, `typecheck`/`test`/`build` зелёные. Заявленный объём ROADMAP 9.3 (регистры/VRAM/CRAM/VSRAM, порты, DMA transfer/fill/copy, H/V-счётчики, VBlank/HInt, рендер плоскостей/скролла/окна/спрайтов/shadow-highlight/left-column blanking, `vdpRegion`/`captureVdpFrames`/`includeVdpMemory`, `render-vdp`) в коде присутствует и покрыт тестами. Критичных P0 нет. Есть **2 P1** (неполный sprite overflow по лимиту пикселей при заявленном в ROADMAP/AGENTS/документации; ошибка выбора приоритета фона в shadow/highlight при прозрачном high-priority пикселе Plane A, способная дать неверную интенсивность) и несколько **P2** (смещение/лишняя запись в DMA Fill — проверить по оракулу до 9.6; мёртвый `pendingControlValue` и не снимаемый `hCounterLatch`; валидация лишних аргументов и `maxSteps`-кэп в `render-vdp`; дублирование `bytesToBase64`; расхождение «17 тестов» в ROADMAP против фактических 19; пробелы тестов). **К следующему шагу (9.4) готово после исправления P1**, P2 желательно закрыть до дифференциальной сверки 9.6.

## Сильные стороны

1. **Корректная архитектурная граница:** `vdp.ts` не содержит Node-зависимостей и импортируется только внутри Extractor (`m68k-emulator.ts`, `emulator-state-tool.ts` — только тип, `services/extractor/src/index.ts`), плюс корневой CLI `src/index.ts` (композиция, разрешено). В `packages/runtime`, `packages/sdk`, `packages/contracts`, `services/studio`, `services/builder` упоминаний `vdp`/`m68k-emulator` нет; `tests/boundaries.test.ts` зелёный.
2. **Детерминизм и отсутствие ROM-утечек:** рендер — чистая функция состояния VDP; тесты фиксируют побайтное равенство повторных прогонов и `runM68kEmulator`, в фикстурах только синтетические ROM/тайлы; реальные ROM/кадры в git не коммитятся.
3. **Хорошее покрытие ключевого поведения:** 19 тестов в `tests/vdp.test.ts` проверяют порты/память/автоинкремент, NTSC/PAL H/V-счётчики, статус и сброс флагов, VBlank (IRQ 6)/HBlank (IRQ 4), DMA transfer/fill/copy и 128-КБ окно, рендер плоскостей/палитр/флипов/приоритетов, HScroll-режимы и 2-cell VScroll, окно (X/Y/L), спрайты (размеры/column-major/flips/палитра/цепочка/маска/collision/overflow по числу спрайтов), S/H, left-column blanking, интеграцию с ROM-обработчиками VBlank/HInt и валидацию параметров инструмента.
4. **Безопасность CLI/инструмента:** `render-vdp` читает ROM только через `resolveExistingInsideWorkspace` (реальный путь + внутри workspace), а `outputPath` — через `resolveExtractedOutputPath` (лексическая проверка + realpath/symlink для `workspace/extracted/`) и требует `.png`; `EmulatorStateTool` валидирует `vdpRegion`, `captureVdpFrames` (0..100000, ≤8), `includeVdpMemory` (boolean).
5. **Документация синхронизирована с кодом и честно фиксирует ограничения:** `knowledge/emulator.md` (раздел 9.3), `knowledge/vdp-registers.md`, `AGENTS.md`, `README.md`, `ROADMAP.md` описывают API и прямо перечисляют приблизительность тактов/HV-тайминга, отсутствие FIFO/interlace/448 строк/Z80/YM до 9.4.

## Проблемы

### P0

Нет.

### P1

1. **Sprite overflow не выставляется при превышении лимита пикселей (320/256), хотя это заявлено в ROADMAP/AGENTS/`knowledge/emulator.md`.**
   - **Где:** `services/extractor/src/core/vdp.ts:813-857` (`readSpriteLine` ставит `overflow = true` только при `sprites.length === maxPerLine`), `:859-904` (`evaluateSpriteLine`), `:1261-1310` (`drawSpriteLine` — `pixelCount`/`maxPixels` только урезают `drawWidth`, но флаг не поднимают); заявления — `ROADMAP.md:494-497`, `AGENTS.md` (раздел 9.3), `knowledge/emulator.md` («лимиты 20/16 спрайтов и 320/256 пикселей, overflow/collision»).
   - **Суть:** строка с 11 спрайтами 4×1 тайла (11×32 = 352 px > 320, но 11 < 20) в H40 будет обрезана по пикселям, но `spriteOverflow`/статус bit6 останутся `false`; аналогично для H32 (16 спрайтов/256 px).
   - **Почему важно:** SOVR — наблюдаемое игрой состояние (и бит статуса, и результат `VdpRenderedFrame`), а дифференциальная сверка 9.6 будет сравнивать кадры/статус с оракулом; текущее поведение даёт ложные расхождения на строках с широкими спрайтами.
   - **Фикс:** в общем для `evaluateSpriteLine`/`drawSpriteLine`/`readSpriteLine` месте ставить `overflow = true` при `pixelCount > maxPixels` (до обрезки), возвращать флаг из `drawSpriteLine`/`evaluateSpriteLine`; добавить тест: H40, 11 спрайтов 4×1 в одной строке (и/или 17 спрайтов 1×1 в H32) → `frame.spriteOverflow === true`, статус bit6 после `advance`/`readStatus`.

2. **Shadow/highlight использует приоритет «любого» слоя (`a.priority || b.priority`), а не приоритет выбранного фонового пикселя.**
   - **Где:** `services/extractor/src/core/vdp.ts:1142` (`const rawPriorityAny = a.priority || b.priority;`), далее `:1191`, `:1198`, `:1202`.
   - **Суть:** если в Plane A стоит тайл с битом приоритета 15, но пиксель прозрачный (color 0), а в Plane B — непрозрачный low-priority пиксель, `bgPixel` корректно выбирается из B (low), но `rawPriorityAny === true` из-за прозрачного A, и фон получает нормальную интенсивность вместо shadow; аналогично искажается интенсивность спрайта поверх такого фона. Тест `tests/vdp.test.ts:497-500` проверяет только normal-режим, не S/H.
   - **Почему важно:** в S/H-режиме (используется рядом игр) неверные пиксели кадра; правило задокументировано как «по выбранному пикселю», а код противоречит ему.
   - **Фикс:** вычислять приоритет выбранного фона (`const bgPriority = bgOpaque && bgPixel.priority;`) и использовать `bgPriority` вместо `rawPriorityAny` для фоновой интенсивности и при выборе интенсивности спрайта (сверить с правилом S/H в GPGX: приоритет спрайта/фона выбранного пикселя); добавить тест S/H: Plane A `tile 0 | 0x8000`, Plane B low-priority красный → ожидать shadow `[128,0,0]` (сейчас `[255,0,0]`).

### P2

1. **DMA Fill: обычная запись data-порта + fill со сдвигом адреса — вероятная неточность относительно железа/оракула.**
   - **Где:** `services/extractor/src/core/vdp.ts:403-411` (`writeData` сначала `busWrite(value)` с автоинкрементом, затем `performDmaFill(value)` с уже инкрементированного `addr`), `:691-722`; тест `tests/vdp.test.ts:289-327` фиксирует именно это поведение ([0x100]=0xaa, [0x101]=0x55, fill с 0x102 на 16 итераций).
   - **Суть:** по документированному поведению VDP запись data-порта при активном DMA Fill задаёт fill-байт и запускает заполнение с текущего адреса; текущая модель делает дополнительную обычную word-запись (лишний байт `0x55` и сдвиг на 2 байта). Если это не совпадает с Genesis Plus GX, VRAM будет расходиться на играх, использующих fill (в т.ч. при очистке/инициализации).
   - **Почему важно:** это VRAM-состояние, влияющее на все последующие кадры и на 9.6; при этом ROADMAP утверждает побайтное совпадение VRAM с оракулом на Dune.
   - **Фикс:** проверить семантику fill на оракуле (минимальный synthetic fill-ROM через `runOracle`; добавить `skipIf`-тест или локальную сверку в 9.6); если подтвердится — при `dmaFillPending` не выполнять `busWrite`, а заполнять с текущего `addr` (и обновлять `addr`/регистры как на железе), поправить тест.

2. **`pendingControlValue` — мёртвое поле: всегда `null`, ветки-обработчики недостижимы.**
   - **Где:** `services/extractor/src/core/vdp.ts:252` (объявление), `:448-452`, `:680-684`, `:739-743` (чтение/сброс), присваивания значения нет.
   - **Суть:** заготовка «отложенной команды» не реализована, но код создаёт впечатление обработки; лишняя сложность и риск неверного понимания при доработке DMA.
   - **Фикс:** либо удалить поле и ветки, либо реализовать сценарий (например, отложенная команда при занятости control-порта) и покрыть тестом.

3. **`hCounterLatch` не сбрасывается: однократный вызов `latchHvCounter()` навсегда замораживает H-счётчик.**
   - **Где:** `services/extractor/src/core/vdp.ts:263`, `:509-514` (`latchHvCounter`), `:773-774` (`currentHCounter` возвращает latch, если не null); очистка только в `reset()` (`:317`).
   - **Суть:** метод публичный, но не покрыт тестами и не связан с реальным latch-битом регистра; после вызова `readHvCounter()`/`summary()` всегда отдают защёлкнутое значение.
   - **Почему важно:** скрытая ловушка для будущих шагов 9.5/9.6 (трассировка H/V), если кто-то воспользуется методом.
   - **Фикс:** реализовать по регистру/флагу (защёлкивание по чтению или управляющему биту с последующим снятием) либо убрать публичный метод до востребования; добавить тест на latch/раз latch.

4. **CLI `render-vdp`: лишние позиционные аргументы молча игнорируются (мёртвая проверка), и `maxSteps` может не хватить на `frames` до 600.**
   - **Где:** `src/index.ts:1234` (`rawArgs = process.argv.slice(4)`), `:1266-1270` (`else if (positionals[2] !== undefined)` — недостижимо, т.к. проверяется только когда `positionals[1] === undefined`), `:1273` (`Math.min(10_000_000, frames * 60000 + 1000)`), `:1301-1303` (`No frame captured`).
   - **Суть:** `render-vdp rom.gen 1 out.png extra` завершится успешно, проигнорировав `extra`. Для `frames=600` при среднем < ~7 тактов на инструкцию (плотный цикл) `maxSteps` упирается в 10M раньше 600-го кадра, и команда падает с «No frame captured» без внятного объяснения, хотя валидный диапазон 1..600.
   - **Фикс:** проверять `positionals.length > 2` после разбора; снять/поднять кэп (например, `min(100_000_000, frames*60000+1000)`) или ориентироваться на `frame-limit` и сообщать, что достигнут лимит шагов; добавить CLI-тест на лишний аргумент и на отсутствие кадра.

5. **Дублирование `bytesToBase64` в `vdp.ts` и `m68k-emulator.ts`.**
   - **Где:** `services/extractor/src/core/vdp.ts:1324-1336` (экспортируется) и `services/extractor/src/core/m68k-emulator.ts:2678` (локальная копия).
   - **Суть:** две идентичные функции; `vdp.ts` уже экспортирует `bytesToBase64`, но `m68k-emulator.ts` не импортирует её.
   - **Фикс:** импортировать `bytesToBase64` из `./vdp.js` в `m68k-emulator.ts` (или вынести в общий browser-safe util).

6. **ROADMAP указывает «17 тестов» в `tests/vdp.test.ts`, фактически их 19.**
   - **Где:** `ROADMAP.md:498`; `tests/vdp.test.ts` — 19 `it(...)` (4 порты/тайминг + 3 DMA + 7 растеризация + 5 интеграция/CLI).
   - **Суть:** мелкое расхождение заявлений с кодом.
   - **Фикс:** поправить число в ROADMAP (или не фиксировать точное число).

## Пробелы тестов

- **Sprite pixel-limit overflow** (320/256 пикселей) и **overflow в H32** (16 спрайтов/64 записи) — не покрыты; закрывает P1-1.
- **S/H: прозрачный high-priority пиксель Plane A над low-priority Plane B**, а также комбинации «low-priority спрайт над high-priority фоном» в S/H — не покрыты; закрывает P1-2.
- **DMA 68k→CRAM/VSRAM** и **fill VSRAM**, а также **длина DMA 0 → 0x10000** (64K) и перенос старших битов источника при DMA 68k (сейчас `reg23 & 0x7f` не инкрементируется при переполнении 128-КБ окна, `vdp.ts:662-679`) — не покрыты.
- **8-битное чтение VRAM** (`VDP_ACCESS.VRAM_READ_8 = 0x0c`, `vdp.ts:390-393`) заявлено, но не тестируется; **зеркала регистров 24..31** (`vdp.ts:593-598`) — тоже.
- **V30 (240 строк)**: VBlank на строке 240, PAL V30 V-счётчик (`vcMax 0x10a`), высота кадра 240 — не тестируются (только NTSC/PAL V28 и `linesPerFrame` PAL).
- **H32**: ширина 256, stride окна 64 байт, рендер спрайтов при 256 px — не тестируются (все рендер-тесты H40).
- **`reset()`**, невалидный `advance(delta)` (`vdp.ts:524-527`), несколько кадров в `captureVdpFrames` (дедупликация/порядок), `captureVdpFrames` при останове до VBlank (`No frame captured`) — не покрыты.
- **CLI `render-vdp` path-guard**: тест `tests/vdp.test.ts:1173-1178` проверяет только неверное расширение (`/x.jpg`), но не выход за `workspace/extracted/` (`../outside.png`) и не symlink-escape; общий `path-guard` покрыт отдельно, но CLI-путь стоит проверить явно.
- **Автоматизированная сверка с оракулом** для VDP (хотя бы синтетический probe-ROM: палитра/тайлы/плоскость/спрайты/статус) отсутствует; заявление о совпадении с Dune на кадре 119 — ручное и не воспроизводится в CI.
- **`EmulatorStateTool` с `captureVdpFrames` >1 кадра и `outputPath`** (сохранение JSON с VDP-полями) — не покрыто (текущий тест без `outputPath`).
