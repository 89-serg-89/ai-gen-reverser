# Автогенерация `autoconfig` (этап 10.5)

`services/extractor/src/core/auto-config.ts` собирает черновик конфига игры и доказательства из
уже существующих авторазборщиков **без `games-configs` и без LLM**:

- `code-map` → `logic.functions` (адрес, число инструкций), кандидаты имён и покрытие;
- `data-map` → `logic.data.tables` для простых таблиц (`recordStride === elementSize`, u8/u16be/u32be)
  и сэмплы текстов/правил в `sources.dataMap`;
- `sound-map` → `soundDriver`, `sounds.z80Driver`, `sounds.music`, `sounds.sfx`,
  `sounds.patchTables` (плоский список FM/PSG/DAC);
- `extract-vdp-assets` → `graphics.vdp` (сцены, спрайт-кадры, анимации, nametable-уровни) как
  подсказка из состояния VDP, без привязки к сжатым ROM-адресам.

Каждое сгенерированное поле имеет запись в `evidence[] { path, confidence, evidence[] }`;
секции в `sections[]` помечены `derived` / `partial` / `not-derived`, есть сводные `confidence` и
`summary`. Ручной конфиг не обязателен: `autoconfig` строит черновик по ROM, а `--manual` добавляет
сравнение с существующим `workspace/games-configs/<game>.json`.

## CLI

```bash
node dist/index.js autoconfig <rom-path> [output-path] \
  [--manual <config-path>] [--id <id>] [--name <name>] \
  [--no-fuzz] [--iterations n] [--fuzz-frames n] [--seed n] [--fuzz-max-steps n] \
  [--frames n] [--region ntsc|pal] \
  [--max-functions n] [--max-tables n] [--max-texts n] [--max-rules n] \
  [--max-songs n] [--max-patch-tables n] [--music-ticks n] [--sfx-ticks n] \
  [--sound-trace] [--sound-frames n] [--sample-rate hz] [--max-trace-addresses n] [--no-trace] \
  [--max-scenes n] [--max-sprite-frames n] [--max-animations n] [--max-levels n] \
  [--max-animation-frames n] [--sheet-width n] [--vdp-max-steps n] \
  [--max-diff-entries n]
```

- ROM и `--manual` берутся только из `workspace/` (`resolveExistingInsideWorkspace` +
  symlink/realpath-проверка); `output-path` (по умолчанию
  `extracted/<slug-rom-файла>/analysis/autoconfig.json`) — только внутри `workspace/extracted/`,
  расширение `.json`.
- `--id` — slug игры (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`); по умолчанию
  `rom_<первые 8 hex sha256>`. `--name` — по умолчанию заголовок ROM (`0x120..0x14F`, затем
  `0x150..0x17F`).
- Fuzz для `code-map`/`data-map` по умолчанию облегчённый: `2` итерации × `4` кадра. `--no-fuzz`
  отключает его и несовместим с `--iterations/--fuzz-frames/--seed/--fuzz-max-steps`.
- `--sound-trace` включает трассу Z80/PCM в `sound-map` (по умолчанию без трассы: только
  статические ссылки `code-map`, `maxSongs=256` по умолчанию в `autoconfig`). `--sound-frames`,
  `--sample-rate`, `--max-trace-addresses` требуют `--sound-trace`. `--no-trace` фиксирует
  статический режим и несовместим с `--sound-trace` и трассовыми опциями.
- `--frames` — кадры VDP-трассы (по умолчанию `120`), `--region` применяется ко всем анализаторам.
  Остальные лимиты пробрасываются в соответствующие модули (`maxFunctions` → code-map,
  `maxTables/maxTexts/maxRules` → data-map, `maxSongs/maxPatchTables/musicTicks/sfxTicks` →
  sound-map, `maxScenes/maxSpriteFrames/maxAnimations/maxLevels/maxAnimationFrames/sheetWidth/
  vdpMaxSteps` → vdp-assets).
- `--manual <config-path>` читает JSON ручного конфига и добавляет `diff`.
- `--max-diff-entries n` (по умолчанию `64`, 1..10000) ограничивает списки `autoOnly`/`manualOnly`
  в группах diff; полные количества остаются в `*Count`, признак усечения — в `truncated`.

```bash
node dist/index.js autoconfig "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/autoconfig.json --id dune \
  --manual workspace/games-configs/dune.json --no-fuzz --frames 2
node dist/index.js autoconfig "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  --sound-trace --sound-frames 2
```

## API

```ts
import {
  analyzeRomAutoConfig,
  diffAutoConfigWithManualConfig,
  validateAutoConfigReport,
  parseAutoConfigReport,
  parseAutoConfigReportJson,
  stringifyAutoConfigReport,
  computeAutoConfigHash,
  AutoConfigError,
  AutoConfigValidationError,
} from "@ai-gen-reverser/extractor/core/auto-config.js";

const report = analyzeRomAutoConfig(romBytes, {
  id: "dune",
  codeMap: { fuzz: false },
  dataMap: { fuzz: false },
  soundMap: { trace: false, maxSongs: 256 },
  vdpAssets: { frames: 2 },
  manualConfig: manualConfigObject, // необязательно; иначе diff = undefined
  limits: { maxDiffEntries: 64, maxDraftFunctions: 100000, maxDraftTables: 4096 },
});

const diff = diffAutoConfigWithManualConfig(report, manualConfigObject, { maxEntries: 64 });
```

`analyzeRomAutoConfig` синхронный, детерминированный; `soundMap` по умолчанию получает
`trace: false` и `maxSongs: 256` (если не переопределено в `options.soundMap`). Ошибки опций/входа —
`AutoConfigError`; `parseAutoConfigReportJson` бросает `AutoConfigValidationError`.
`computeAutoConfigHash` — SHA-256 канонического JSON.

## Отчёт (`autoconfig` v1, zod `.strict()`)

- `schemaVersion: 1`, `format: "autoconfig"`, `source { engine, version }`,
  `rom { size, sha256 }`, `config { codeMap, dataMap, soundMap, vdpAssets }` — нормализованные
  конфиги вложенных отчётов (их `config`), `confidence` (худшая среди `derived`/`partial`-секций),
  `warnings[]`.
- `evidence[]` — `{ path, confidence, evidence[] }` для каждого сгенерированного поля:
  `id`, `name`, `soundDriver`, `sounds.z80Driver`, `sounds.music.<songId>`, `sounds.sfx.<songId>`,
  `sounds.patchTables.<tableId>`, `logic.functions.<key>`, `logic.data.tables.<tableId>`,
  `graphics.vdp.{scenes,sprites,animations,levels}.<id>`.
- `sections[]` — `{ name, status, confidence, evidence[] }`: `identity`, `sound`, `logic`, `data`,
  `graphics` (`partial`: только VDP-состояние), `compression` и `gameplay` (`not-derived`).
- `draft` — черновик конфига:
  - `id`, `name`, `knownCompression` (пока всегда `[]`), опционально `soundDriver`;
  - `sounds.z80Driver { address, size?, compression? }`, `sounds.music`/`sounds.sfx`
    (`Record<key, { bankAddress, songId, durationTicks }>`), `sounds.patchTables[]`
    (`{ id, kind, address, recordCount }`) — **плоский список**, группировка в именованные
    `sounds.patches` не угадывается;
  - `logic.functions` (`Record<key, { address, instructionCount }>`),
    `logic.data.tables` (`Record<id, { address, entrySize, count, fields }>`) — только простые
    таблицы, представимые `DataTableConfig`; остальные учитываются в
    `sources.dataMap.skippedTables`;
  - `graphics.vdp { scenes[], sprites[], animations[], levels[] }` — компактные метаданные без
    base64/PNG; сами PNG получаются через `extract-vdp-assets`.
- `sources` — сводки вложенных отчётов: `codeMap.coverage`, `dataMap` (счётчики + до 5
  `textSamples`/`ruleSamples`), `soundMap` (водитель, счётчики, `trace`, сколько сгенерировано),
  `vdpAssets` (`analyzedFrames`, `region`, `summary`).
- `summary` — счётчики для валидации: `evidenceCount`, `sections` по статусам,
  `generatedFunctions/Tables/Songs/PatchTables`, `vdpScenes/Sprites/Animations/Levels`, `hasDiff`.
- `diff?` — присутствует только при сравнении с ручным конфигом.

## Diff с ручным конфигом

`diff` содержит `manual { id?, name?, soundDriver?, sections[] }`, `summary`, группы
`matched`/`mismatched`/`autoOnly`/`manualOnly` (с `autoOnlyCount`/`manualOnlyCount`/`truncated`) для
`fields`, `songs`, `patchTables`, `functions`, `tables`, а также `manualOnlySections[]` (ручные
секции, которые `autoconfig` не выводит) и `warnings[]`.

Правила сравнения:

- адреса нормализуются (`0x...` с любым числом ведущих hex-цифр и десятичные числа → 24-bit,
  вывод в `0xXXXXXX`); сравниваются значения, а не форматирование;
- поля: `id`, `name`, `soundDriver`, `sounds.z80Driver.address/size/compression`;
  `knownCompression` помечается `manual-only` (не выводится автоматически);
- песни (`sounds.music`/`sfx`): ключ `bankAddress:songId` (`0x0F6363:20`); сравниваются `kind` и
  `durationTicks`, если заданы вручную; лишние автоматические кандидаты — `autoOnly`;
- таблицы патчей: набор `(kind, address)` из ручных `sounds.patches.*` (FM/PSG/PCM) против
  `draft.sounds.patchTables`; сравнение по адресу и виду;
- функции: по адресу; при заданном вручную `instructionCount` расхождение — `mismatch`; различие
  ключей-имён отражается в `note`, но не считается расхождением значения;
- таблицы данных: по адресу, при заданных вручную `entrySize`/`count` — сравнение значений;
- `summary.matchRatio = matchedEntries / (matchedEntries + mismatchedEntries + manualOnlyEntries)`
  (auto-only кандидаты автоматического разбора не штрафуют совпадение с ручным конфигом);
- `manualOnlySections` перечисляет не выводимые автогенерацией ручные секции:
  `graphics.titleScreen`/`graphics.sprites` (сжатые ROM-адреса не выводятся), `levels`,
  `gameplay`, `remake`, `knownAddresses`, `logic.data.entryPoints`, `logic.data.constants`, `notes`.

## Проверка на Dune

Локальный прогон (`skipIf` без ROM/конфига; см. `tests/auto-config.test.ts`):

- драйвер `GEMS`, `0x002952`, размер `6282` — совпадает с `soundDriver`, адресом и размером
  `sounds.z80Driver` ручного конфига;
- `mainTheme` (`0x0CF970:0`) и `missionSelect` (`0x0F6363:20`) совпадают по bank/songId/kind/
  durationTicks; `titleCue` (`0x0CF970:10`) остаётся `manual-only`;
- все 6 таблиц патчей (FM/PSG/DAC для `title`/`mission`) найдены по плоским `sounds.patchTables`;
- функции `waitForVBlank` (`0x000FD4`) и `runGameSessionLoop` (`0x0124DC`) совпадают по адресу и
  `instructionCount`; у `readJoystickInput` (`0x000EC0`) адрес совпадает, а `instructionCount`
  расходится (авто `45` против ручных `39`) — `mismatch`;
- ручные `graphics.titleScreen`, `graphics.sprites`, `gameplay`, `remake`, `knownAddresses`,
  `logic.data.entryPoints`, `notes` перечисляются как `manualOnlySections`; `graphics`, `gameplay`,
  `compression` в `sections` — `partial`/`not-derived`.

## Ограничения

- Это композиция кандидатов существующих авторазборщиков, а не новая семантика: звук без
  `--sound-trace` опирается на статические ссылки (много `medium`-кандидатов, Dune: 160 песен);
  с трассой confidence выше, но появляется зависимость от длины прогона и региона.
- Группировка таблиц патчей в именованные `sounds.patches` наборы и привязка песен к наборам не
  выводятся; слой `patches`/`music.patches` требует ручного/семантического решения.
- `graphics` из VDP-состояния не содержит ROM-адресов сжатых тайлов/план/спрайтов, поэтому
  `graphics.titleScreen`/`graphics.sprites` и `levels` (в формате `GameConfig`) не генерируются;
  `knownCompression` не определяется. ROM-адреса остаются ручными, если нужен классический путь
  `extract-graphics`/`extract-sprites`.
- Из `data-map` в черновик попадают только простые таблицы; тексты, правила и таблицы с
  нетривиальным stride остаются в `sources.dataMap`/отчёте `data-map`.
- `gameplay` (сущности/правила) и `remake` не выводятся; `textSamples`/`ruleSamples` ограничены
  пятью записями.
- ROM и производные отчёты — локальные dev-данные: `autoconfig` пишет только в
  `workspace/extracted/`; синтетические фикстуры в тестах, реальные байты Dune/Sonic в git не
  попадают.
