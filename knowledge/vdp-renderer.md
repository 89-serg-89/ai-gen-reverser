# Браузерное железо: VDP-рендерер Runtime, снимки `vdp-state` и golden-сверка (Этап 12.1)

VDP Genesis (регистры, VRAM/CRAM/VSRAM, DMA, H/V-счётчики, прерывания и
растеризация кадра) перенесён в браузерный пакет Runtime:
`packages/runtime/src/core/vdp.ts`. Extractor (`services/extractor/src/core/vdp.ts`)
остался тонким реэкспортом для эмулятора/HLE/CLI. Рендерер не использует Node,
ROM или DOM-глобалы: он принимает состояние VDP (VRAM/CRAM/VSRAM/регистры) и
отдаёт RGBA-кадр/`ImageData` для Canvas 2D.

## Модули и API

- `packages/runtime/src/core/vdp.ts`:
  - `GenesisVdp`, `VDP_REG`, `VDP_ACCESS`, `VDP_VRAM_SIZE`, `VDP_CRAM_COLORS`,
    `VDP_VSRAM_WORDS`, `VDP_REGISTER_COUNT` — детерминированная модель VDP:
    data/control/status/HV-порты, CRAM-упаковка `packCramWord`/`unpackCramWord`,
    `vdpColorToRgb`, DMA 68k→VRAM/CRAM/VSRAM (окно 128 КБ), Fill, Copy,
    VBlank (IRQ 6) / HBlank (IRQ 4), лимиты спрайтов/пикселей строки.
  - `renderVdpFrame(vdp, frameNumber?, { paletteCycles?, timeMs? }?)` и
    `vdp.renderFrame(...)` — растеризация активной области 320/256×224/240 в
    RGBA8: плоскости A/B, окно (split X/Y, полная строка/полоса), HScroll
    (режимы 0..3; положительный HScroll сдвигает плоскость вправо,
    `worldX = (screenX - scroll) mod ширина`), VSRAM (включая 2-cell),
    палитровые линии 0..3, flips, приоритеты слоёв/спрайтов, SAT-цепочка
    (column-major, маска X=0, overflow, collision), shadow/highlight (точный
    порт merge-LUT GPGX `make_lut_bg_ste`/`make_lut_bgobj_ste`:
    приоритеты фона/спрайтов, прозрачные пиксели с priority-битом, спец-цвета
    палитры 3 — 14/15), left-column blanking.
  - `applyCramPaletteCycles(cram, cycles, timeMs)` — вращение цветов диапазона
    `start..end` линии `paletteLine` CRAM (0..3) на `floor(timeMs / speedMs)`
    шагов (`reverse` — назад); возвращает копию, исходная CRAM не меняется.
    Семантика совпадает с `applyPaletteCycles` уровней (`level-renderer.ts`),
    включая пересекающиеся циклы: каждый следующий цикл видит результат
    предыдущего.
  - Снимки: `snapshotVdpState(vdp, options?)` → `VdpStateSnapshot`,
    `createVdpFromSnapshot(snapshot)` → новый `GenesisVdp`,
    `vdp.loadStateSnapshot(snapshot)` (проверяет совпадение региона и
    `cyclesPerFrame`), `renderVdpState(vdp | snapshot, options?)`.
  - Canvas 2D backend: `renderVdpFrameToImageData(frame, scale = 1)` (RGBA →
    `Uint8ClampedArray`, целочисленный nearest-neighbor масштаб 1..8),
    `drawVdpFrameToCanvas(ctx, frame, { dx, dy, scale })` (результат
    `renderVdpFrameToImageData` — plain-объект; перед `putImageData` пиксели
    копируются в настоящий `ImageData` из `ctx.createImageData`, иначе браузер
    бросает `parameter 1 is not of type 'ImageData'`),
    `drawVdpStateToCanvas(ctx, vdp | snapshot, options)` — `ctx.putImageData` с
    `imageSmoothingEnabled = false`.
  - Base64 без Node: `bytesToBase64` (сборка кусками + один `join`, чтобы не держать
    cons-строки V8 на больших кадрах — TD-151), `base64ToBytes` (с проверкой длины).
- `packages/contracts/src/vdp-state.ts` — браузерно-безопасная zod-схема
  `vdp-state` v1 (`VDP_STATE_SCHEMA_VERSION = 1`, `format: "vdp-state"`),
  `validateVdpStateSnapshot`/`parseVdpStateSnapshot`/
  `parseVdpStateSnapshotJson`/`stringifyVdpStateSnapshot`,
  `VdpStateValidationError`.

## Формат `vdp-state` v1

```jsonc
{
  "schemaVersion": 1,
  "format": "vdp-state",
  "region": "ntsc",                 // "ntsc" | "pal"
  "frame": 12, "line": 37,
  "cycles": 123456, "cyclesIntoLine": 123,
  "cyclesPerLine": 489, "cyclesPerFrame": 128006, "linesPerFrame": 262,
  "hCounter": 64, "vCounter": 37,
  "hIntCounter": 0, "oddFrame": false, "status": 512,
  "registers": [0, 4, /* ... 24 байта 0..255 */],
  "vramBase64": "<64 КБ>",          // ровно 65536 байт
  "cramBase64": "<128 байт>",       // 64 слова BE16, младшие 9 бит (BBBGGGRRR)
  "vsramBase64": "<80 байт>",       // 40 слов BE16
  "dma": { "transfers": 0, "fillOps": 1, "copyOps": 1, "wordsTransferred": 12 },
  "interrupts": { "vblankCount": 1, "hblankCount": 20 },
  "flags": {
    "vblankActive": false, "vblankPending": false, "hblankPending": false,
    "dmaFillPending": false, "spriteOverflow": false, "spriteCollision": false,
    "displayEnabled": true, "shadowHighlight": false
  },
  "activeWidth": 320, "activeHeight": 224,
  "h40": true, "v30": false,
  "paletteCycles": []               // PaletteCycle[] (по умолчанию пусто)
}
```

Валидация проверяет: длины и base64-длины VRAM/CRAM/VSRAM, 24 регистра
0..255, связи `h40`/`v30`/`activeWidth`/`activeHeight`/`flags.displayEnabled`/
`flags.shadowHighlight` с битами регистров 1/12, `linesPerFrame` региона
(262/313), `cyclesPerLine = max(1, ceil(cyclesPerFrame / linesPerFrame))`,
согласованность `cycles`/`cyclesIntoLine`/`hCounter` и `vCounter` с
`line`/`frame`, диапазоны `paletteCycles` (`start <= end`) и
`format`/`schemaVersion`. Снимок не хранит внутренние `addr`/`code`/FIFO
контроллера доступа — после загрузки они сбрасываются; для рендера/счётчиков
и продолжения покадрового исполнения состояния достаточно.

## Особенность палитры: регистр 0, бит 2

Как в Genesis Plus GX (`color_update_m5`), при `(reg0 & 0x04) === 0` CRAM
ограничивается 1 битом на канал (маска `0x49` от упакованного 9-битного
цвета), а при установленном бите используется полная 9-битная палитра.
4-битные уровни канала (0..15): `normal = 2c`, `shadow = c`,
`highlight = c + 7`; перевод в RGB8 — `round(level4 * 255 / 15)` (полная
шкала 15, а не 14: `normal c=7` = 14/15 → 238, `shadow c=7` = 7/15 → 119).
Это совпадает с оракулом GPGX после 3-битного квантования (его RGB565 даёт
239/115, различие только в квантовании 5/6 бит). Golden-probe с
тайлами/плоскостями/окном/скроллом/спрайтами/S-H проверяет как полную, так
и 1-битную палитру; скролл-скрин и merge-LUT S/H сверены с ним (см. ниже).

## Golden-сверка с оракулом

- `services/extractor/src/oracle/vdp-golden.ts` (dev-only, рядом с оракулом;
  в Runtime/SDK/Studio/Builder/продукт не входит):
  - `compareVdpFrames(oracle, renderer, { minMatchRatio? })` — сравнение
    RGBA-кадров по квантованным 3-битным каналам RGB (RGB565 оракула ↔ RGB8
    рендерера) и признаку непрозрачности (`alpha >= 128`); размеры должны
    совпадать, иначе `sizeMatch: false`/`passed: false`; метрики
    `comparedPixels`/`matchedPixels`/`differingPixels`/
    `colorMismatchPixels`/`alphaMismatchPixels`/`matchRatio`/`firstMismatch`.
  - `runVdpGoldenComparison(options, deps?)` — один выбранный кадр `frame`
    (по умолчанию последний) из `frames` 1..600: оракул `runOracle`
    (`capturePngFrames: [frame]`, `snapshotFrames: []`) и рендерер Runtime
    через `runM68kEmulator` (`captureVdpFrames: [frame]`; эмулятор рендерит
    общим `renderVdpFrame`, `inputFrames` из RetroPad-скрипта). Внедряемые
    `deps.captureOracleFrame`/`deps.captureRendererFrame` позволяют тестам
    обойтись без WASM-оракула.
  - Отчёт `vdp-golden` v1 (`schemaVersion`, `format`, `source`, `oracle`
    {engine,id,observed}, `rom {size,sha256}`, `config {frames,frame,region,
    cyclesPerFrame,inputEvents,maxSteps,minMatchRatio}`, `renderer
    {stopReason,halted,frames,steps,cycles}`, `frames {oracle{width,height,
    sha256,opaquePixels}, renderer{...}, comparison}`, `warnings`) валидируется
    `validateVdpGoldenReport`/`parseVdpGoldenReport`/
    `parseVdpGoldenReportJson`/`stringifyVdpGoldenReport`
    (`VdpGoldenReportValidationError`), включая кросс-поля сравнения и
    `firstMismatch`/`passed`/`equal`/`ratio`.
- CLI `vdp-golden <rom-path> [frames] [--frame n] [--region ntsc|pal]
  [--input <file>] [--min-match-ratio r] [--output <path>]`:
  - ROM/`--input` только из `workspace/`, `--output` — только `.json` внутри
    `workspace/extracted/`; печатает сводку оракула/рендерера/сравнения и
    сохраняет отчёт; код 0 при успешной диагностике (даже `passed=false`),
    1 — ошибки опций/путей/недоступный оракул.
- Оракул — внешний dev-инструмент с некоммерческой лицензией: пакет
  `romdev-core-gpgx` не входит в манифесты/лок/Docker/продукт; границы
  закреплены `tests/boundaries.test.ts`, подробности — [oracle.md](oracle.md).

## Тесты

- `tests/vdp-renderer.test.ts`: принадлежность VDP Runtime (Extractor
  реэкспортирует), DMA/H/V и снимок `vdp-state` (round-trip, рендер совпадает,
  продолжение счётчиков), негативы валидации снимка, палитровые циклы
  (forward/reverse/неизменность CRAM/снимок), Canvas backend (putImageData,
  масштаб/смещение/валидация), ограничение палитры `reg0 & 4`, golden-хеш
  синтетической сцены; `tests/vdp.test.ts` — прежние тесты VDP через
  реэкспорт Extractor.
- `tests/vdp-golden.test.ts`: квантование/сравнение кадров и метрики,
  `runVdpGoldenComparison` с внедрёнными зависимостями, валидация отчёта и
  негативы, CLI-валидация без оракула, `skipIf`-тесты с реальным оракулом:
  синтетический VDP-probe с тайлами/плоскостями A+B/окном/HScroll+VScroll/
  SAT (2×2 + flips + приоритеты)/S-H и вариантами `reg0=0x00|0x04`,
  `reg12=0x81|0x89` — 100% совпадение квантованных пикселей; CLI-запись
  отчёта в `workspace/extracted/`. Golden-probe ловит регрессии знака
  HScroll, scaling shadow/highlight и merge-LUT S/H.

## Ограничения 12.1

- Canvas-бэкенд — Canvas 2D (`createImageData`/`putImageData`), WebGL-бэкенд
  не реализован; кадр ограничен активной областью (без overscan).
- Тайминги H/V и счётчики приближённые (как в 9.3), DMA синхронный; снимок
  не сохраняет FIFO/адресный регистр/`code`/`pending` и `pendingIrqLevel`.
- Палитровые циклы применяются в рендере к копии CRAM по `timeMs`, а не
  эмулируют запись CRAM игровым кодом; `renderFrame` без опций неизменен.
- С 12.4 VDP-рендерер подключён к сцене `native`/режиму точной копии в `main.ts`
  (`drawVdpFrameToCanvas`, Canvas 2D) — см. `knowledge/native-scenes.md`; звук/AudioWorklet — 12.2,
  ввод/регионы/сейвы — 12.3 (см. `knowledge/input-regions-saves.md`),
  производительность/headless-корпус — 12.5.
- Golden-сверка сравнивает один кадр по квантованным 3-битным цветам и
  непрозрачности, не проверяет звук/RAM/тайминги; оракул доступен только
  локально (`workspace/oracle/` или `ORACLE_PACKAGE_PATH`), иначе тесты
  скипаются, а CLI возвращает код 1.

## Этап 12.6: точная сетка, vblank-first, геометрия и DMA по тактам

- Региональная сетка: `cyclesPerFrame = 128006` (NTSC) / `152923` (PAL), границы строк
  `ceil(line*3420/7)`, `cyclesPerLine = ceil(cyclesPerFrame/linesPerFrame) = 489`;
  явный `cyclesPerFrame` сохраняет floor-сетку.
- `frameStart: "vblank"` (по умолчанию для региональной сетки через HLE): кадр идёт
  VBlank-строками (192..261), VINT на +110 (H32) / +113 (H40) тактов, затем активные строки;
  в кадре 0 VINT подавляется (после сброса VDP уже в vblank). `frameStart: "active"` —
  прежняя фаза для явного `cyclesPerFrame`.
- Геометрия завершённого кадра лагает на 1 кадр: до записи регистров режима — 256×192,
  после — активный размер (`outputWidth/Height`, `completedOutputWidth/Height`); рендер HLE
  использует `colorSpace: "rgb565"` (5/6 бит, нормальный уровень 15 → 239; по умолчанию
  `rgb8` — 238).
- DMA Fill/Copy асинхронны: прогресс начисляется при `advance`/`advanceCycles`
  (`dmaUnitsPerLine`: blanking 166/204, active 16/18; copy и 68k→VRAM делят на 2),
  статусный бит 1 (`busy`) активен во время DMA/`dmaBusyUntilCycle`; 68k→VDP DMA выставляет
  CPU-простой (`takeCpuStallCycles`). В тестах после запуска fill/copy нужно продвигать VDP.
- Снимок `vdp-state` v1 валидирует `cyclesIntoLine`/`hCounter` по ceil-границе строки для
  региональной сетки (для явного `cyclesPerFrame` — floor). Ограничение снимка v1: фаза
  `frameStart` (`vblank`/`active`) и состояние активного DMA (`activeDma`: remaining/unitAcc/
  источник) в схему не входят; снимок VDP в `vblank-first` или посреди асинхронного Fill/Copy
  не гарантирует корректный round-trip (создавайте снимок после завершения DMA и в совместимой
  активной фазе); при необходимости расширить схему в следующих версиях.
