# Извлечение графики, спрайтов, анимаций, уровней и сцен из VDP-трасс (Этап 10.2)

`services/extractor/src/core/vdp-assets.ts` разбирает уже распакованное игрой состояние VDP:
на границах кадров в VRAM/CRAM/VSRAM/SAT/регистрах VDP лежат готовые тайлы, палитры,
nametable-ы, спрайты и параметры скролла. Декодеры сжатия (Kosinski/Nemesis/Enigma/Dune)
для этого шага не нужны — они остаются оптимизацией для `extract-graphics`/`extract-sprites`,
а здесь источником является трасса исполнения ROM.

## Вход: HardwareTrace

Модуль принимает `HardwareTrace` (Этап 9.5) или сам запускает ROM в `runM68kEmulator`:
- обязательны регистры VDP (`delta.registers` есть у каждой VDP-дельты эмулятора);
- обязательны байты изменённых диапазонов VRAM (`includeVdpDeltaData: true`);
- `rangesTruncated` хотя бы у одной дельты — ошибка (`VdpAssetsError`), нужно увеличить
  `maxVdpDeltaRanges` (эмуляторный запуск использует 16384);
- трасса оракула (Genesis Plus GX) содержит только VRAM без регистров VDP и для этого
  анализа не подходит — будет понятная ошибка.

`reconstructVdpTraceFrames(trace, { maxFrames? })` применяет дельты по порядку, склеивает
несколько дельт одного кадра и возвращает состояние VDP на каждый кадр (первый кадр — 0,
последний — `>= config.frames`). По умолчанию анализируется до 601 кадра (кадры 0..600),
`extractVdpAssetsFromRom({ frames })` принимает `frames` 1..600 и прогоняет эмулятор с
`maxFrames: frames`, `exceptionMode: "vector"`, `hardwareTrace: { includeVdpDeltaData: true,
includeRamData: false, ramSnapshots: [], maxVdpDeltaRanges: 16384 }`.

## Что извлекается

1. **Сцены.** Кадр с выключенным display пропускается; видимые кадры группируются по
   сигнатуре сцены: видеорежим (H40/V30), базы и размеры плоскостей A/B, база и режим
   HScroll-таблицы и содержимое таблиц Plane A/Plane B. Последовательные кадры с одинаковой
   сигнатурой — одна сцена; представительный кадр — самый частый рендер в сегменте (при
   равенстве — последний кадр). Сцена получает `kind`: `static` (один уникальный рендер),
   `scrolling` (менялись HScroll/VScroll за сцену) или `dynamic` (рендер менялся без скролла).
   Для каждой сцены сохраняются PNG (`scenes/scene_NNN.png`), палитры 4 линий, nametable-ы
   плоскостей (big-endian слова `wordsBase64`), список видимых спрайтов, диапазоны скролла
   и счётчики уникальных кадров/палитр.
2. **Палитры.** 16-цветные линии CRAM представительного кадра (4 линии на сцену), уникальные
   по `(line, sha256)`: `id = palette_<line>_<sha8>`, цвета `{ cram, rgb, hex }`,
   `firstFrame`/`lastFrame` — диапазон всей сцены, где палитра используется, `sceneIds` — сцены
   использования. Палитровые анимации/фейды внутри сцены видны в
   `frameDigests.uniquePaletteCount`, но в `palettes[]` попадает состояние представительного кадра.
3. **Тайлсет.** Все тайлы 4bpp, на которые ссылаются nametable-ы сцен (0..2047, включая
   нулевые слова → тайл 0): `sourceIndex`, `sha256`, `dataBase64` (32 байта). Если один и тот
   же VRAM-индекс в разных сценах содержит разные байты, сохраняется первая версия и
   добавляется warning.
4. **Спрайты.** SAT читается по link-цепочке от записи 0 (до 80 записей); видимыми считаются
   записи с ненулевыми X/Y, пересекающие экран. Спрайт собирается из тайлов column-major,
   цвет 0 прозрачен, flips и палитровая линия учитываются в RGBA. Уникальный визуальный кадр
   (`sprites[]`) дедуплицируется по `width×height + sha256(RGBA)`: `id = sprite_NNNN`,
   метаданные первого появления (позиция, тайлы, палитра, flips/priority), `tileDataBase64`
   (собственные байты тайлов кадра, независимы от изменений тайлсета), кадры/число появлений.
5. **Анимации.** Для каждого слота SAT отслеживаются видимые кадры подряд; при пропаже
   спрайта или смене визуала трек закрывается/продолжается. Серия из ≥2 разных визуальных
   кадров становится кандидатом (`id = anim_NNNN`): RLE по кадрам, поиск повторяющегося
   цикла (учитываются и id кадров, и длительности; префикс до цикла отбрасывается),
   `loop`/`repetitions`, `frameCount = sum(durationFrames) * repetitions`,
   `endFrame - startFrame + 1 === frameCount`. Опция `maxAnimationFrames` (2..64, по умолчанию
   16) обрезает длинные непериодические последовательности с warning.
6. **Уровни.** Для плоскости сцены с ненулевыми ячейками, которая больше экрана
   (64×32, 128×32 и т.п.) или в сцене наблюдался скролл, создаётся `levels[]`
   (`id = level_NNN`): `sceneId`, `plane`, `baseAddress`, `columns/rows`, пиксельные размеры,
   `oversized`, `scrollChanged`, `scrollable`, `wordsBase64`, `nameTableSha256`,
   `nonZeroEntries`, `distinctTiles`. В `scenes[].planes[]` проставляется `levelId`.
7. **Спрайт-лист.** Все уникальные спрайт-кадры упаковываются полками в PNG
   `sprites/sheet.png` (ширина `sheetWidth`, 64..2048, по умолчанию 256; максимальная ширина
   спрайт-кадра 32 px, поэтому полотно не расширяется; пустой список → 1×1);
   `spriteSheet.frames[]` содержит координаты каждого кадра.

Все PNG возвращаются в `VdpAssetAnalysis.files` (`{ path, kind, width, height, png, sha256 }`);
`report.artifacts[]` перечисляет их с теми же sha256. Отчёт детерминирован: одинаковый
`HardwareTrace`/ROM и опции дают одинаковые JSON-хеши (`computeVdpAssetsReportHash`) и PNG.

## Отчёт `vdp-assets` v1

`vdpAssetsReportSchema` (zod, `.strict()`): `schemaVersion: 1`, `format: "vdp-assets"`,
`source`, `rom { size, sha256 }`, `config { mode: "emulator"|"trace", framesRequested,
analyzedFrames, firstFrame, lastFrame, region, maxScenes, maxSpriteFrames, maxAnimations,
maxLevels, maxAnimationFrames, sheetWidth }`, `summary` (счётчики кадров/сцен по видам/палитр/
тайлов/спрайтов/анимаций/уровней/артефактов), `palettes[]`, `tileset`, `scenes[]`, `levels[]`,
`sprites[]`, `spriteSheet`, `animations[]`, `artifacts[]`, `warnings[]`. Валидация
`validateVdpAssetsReport`/`parseVdpAssetsReport`/`parseVdpAssetsReportJson`/
`stringifyVdpAssetsReport` (`VdpAssetsValidationError`) проверяет:
- согласованность `summary` с массивами и видами сцен;
- палитры: 16 цветов, `rgb`/`hex` соответствуют `cram`, `sha256` и `id` соответствуют цветам;
- тайлы: сортировка/уникальность `sourceIndex`, 32 байта и sha256 `dataBase64`;
- сцены: хронология без пересечений, `frameCount = endFrame - startFrame + 1`, границы
  `config.firstFrame..lastFrame`, размеры по видеорежиму, палитры/уровни/спрайты существуют,
  `wordsBase64` = `columns*rows*2` байт с совпадающим `nameTableSha256`, счётчики
  `nonZeroEntries`/`distinctTiles`, ссылки `levelId`, `kind`/`frameDigests`/`scrollObserved`
  согласованы, `image` указывает на scene-артефакт этой сцены;
- уровни: уникальные id и пары `sceneId:plane`, длина слов, sha256, размеры, `scrollable`;
- спрайты: размеры кратны 8, длина `tiles`/`tileDataBase64`, уникальные id;
- спрайт-лист: все спрайты ровно по одному разу, прямоугольник в границах, есть артефакт;
- анимации: неизвестные/соседние одинаковые спрайты, `frameCount = sum(durations) *
  repetitions = endFrame - startFrame + 1`, `loop` ⇒ `repetitions >= 2`, иначе 1;
- артефакты: безопасные относительные пути без `..`/`\`, уникальность.

## API и CLI

```ts
reconstructVdpTraceFrames(trace, { maxFrames? })        // состояния VDP по кадрам
parseVisibleSatEntries(vdp)                             // видимые SAT-записи (для тестов/инструментов)
analyzeVdpTraceAssets(trace, options?)                  // { report, files }
extractVdpAssetsFromRom(rom, { frames?, region?, inputFrames?, maxSteps?, cyclesPerFrame?, ...limits })
validateVdpAssetsReport / parseVdpAssetsReport / parseVdpAssetsReportJson / stringifyVdpAssetsReport
computeVdpAssetsReportHash(report)
```

Опции лимитов: `maxScenes` 1..512 (64), `maxSpriteFrames` 1..2048 (256), `maxAnimations`
0..512 (64), `maxLevels` 0..256 (64), `maxAnimationFrames` 2..64 (16), `sheetWidth` 64..2048
(256), `maxFrames` 1..601 (601). `frames` 1..600 (120), `maxSteps` 1..50 000 000 (по
умолчанию `min(50M, max(1M, frames*500000))`). Превышение лимитов не ломает отчёт — добавляет
warning `... truncated to N`.

```bash
node dist/index.js extract-vdp-assets <rom> [output-path] [--frames n] [--region ntsc|pal] \
  [--trace file] [--max-scenes n] [--max-sprite-frames n] [--max-animations n] \
  [--max-levels n] [--max-animation-frames n] [--sheet-width n] [--max-steps n]
```

- По умолчанию запускает эмулятор на 120 кадрах и пишет `extracted/<slug>/vdp/vdp_assets.json`
  + `scenes/*.png`, `sprites/sheet.png` рядом (только внутри `workspace/extracted/`,
  path-guard и symlink-realpath).
- `--trace file` читает `HardwareTrace` JSON только из `workspace/` (путь от workspace или
  cwd), проверяет совпадение размера/sha256 с переданным ROM и не запускает эмулятор;
  `--frames`/`--max-steps` с `--trace` не сочетаются.
- `output-path` — только `.json` внутри `workspace/extracted/`; PNG пишутся в каталог отчёта.
- Печатает `VDP assets saved: ...`, `Frames: ...`, `Scenes: ..., palettes: ..., tiles: ...`,
  строки сцен/анимаций и `Warning: ...`; код 1 при ошибках опций/путей/трассы.

## Ограничения и эвристики

- Восстановление идёт по снимкам состояния на границах кадров (не такт-точный лог шины):
  промежуточное состояние VRAM внутри кадра (до следующей границы) и «мигающие» спрайты
  видны только на кадрах, попавших в трассу.
- Сигнатура сцены не включает палитру, скролл, спрайты и окно; смена только палитры/спрайтов
  остаётся той же сценой (`kind: dynamic`), а смена nametable/режима начинает новую сцену.
  Игры, которые стримят nametable-колонки во время скролла, могут дать много сцен — лимит
  `maxScenes` и warning; это эвристика, а не семантический разбор.
- Спрайты вне экрана/с Y=0 или X=0 не считаются видимыми; маска X=0 после ненулевого X
  (аппаратное «скрыть остальные»), лимиты 20/16 спрайтов и overflow-флаги не моделируются
  в списке спрайтов (рендер сцены при этом использует `renderVdpFrame` с этими правилами).
- Треки анимаций привязаны к индексу SAT-слота: если игра переиспользует слот под другого
  персонажа без пропуска кадра, кадры могут попасть в один трек; `loop` — периодический
  хвост с равными id/длительностями, вступление до цикла отбрасывается.
- Палитра сцены — представительный кадр; фейды и палитровые циклы не разворачиваются в
  отдельные кадры (видны `uniquePaletteCount`). Тайлсет хранит первое содержимое VRAM-индекса,
  меняющиеся тайлы дают warning; собственные байты спрайт-кадра сохраняются в `sprites[]`.
- Уровни — это nametable-плоскости в VRAM (до 128×128 тайлов), а не разобранные игровые
  комнаты/метатайлы; HUD-окно и палитровые циклы остаются в рендере/сцене.
- Выход — производные данные (`workspace/extracted/`), локальные артефакты не коммитятся;
  ROM-поля (`romPath`) в отчёт не попадают, только `{ size, sha256 }`.
- `extractVdpAssetsFromRom` не использует `games-configs`, LLM, r2 и оракула; локальный
  прогон Dune 120 кадров даёт сцену SEGA-лога и валидируемый отчёт (см. `tests/vdp-assets.test.ts`),
  но полный титульный экран Dune появляется позже — увеличивайте `--frames`/лимит кадров.

## Тесты

`tests/vdp-assets.test.ts`: реконструкция состояний и негативы трассы (нет регистров/VRAM
данных/усечение/обрыв байтов), синтетический 68k-ROM (две сцены, статичная и прокручиваемая,
палитры, тайлсет, nametable-ы, уровни, три спрайт-кадра, зацикленная анимация), статичный-ROM
без анимаций, лимиты/усечения, `maxAnimationFrames`, валидация отчёта/JSON и негативы,
CLI (ROM-режим, свой output, `--trace`, ошибки аргументов/путей/трассы), локальный Dune
`skipIf(!fs.existsSync(DUNE_PATH))`. Документация — этот файл, `AGENTS.md`, `ROADMAP.md`,
`README.md`.
