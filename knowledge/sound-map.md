# Звук из трасс (`sound-map`, этап 10.4)

`services/extractor/src/core/sound-map.ts` строит отчёт `sound-map` v1 по ROM **без `games-configs`**:
трассирует обращения Z80 к банковому ROM-окну во встроенном эмуляторе, захватывает PCM трассы и
переиспользует GEMS-парсеры (`parseGemsSong`, `parseGemsPatchTable`, `parseGemsPsgTable`,
`parseGemsDacTable`) там, где они применимы (драйвер `GEMS` или в трассе есть чтения Z80 из ROM).

## CLI

```bash
node dist/index.js sound-map <rom-path> [output-path] \
  [--frames n] [--region ntsc|pal] [--max-steps n] \
  [--max-songs n] [--max-patch-tables n] \
  [--music-ticks n] [--sfx-ticks n] [--sample-rate hz] \
  [--max-trace-addresses n] [--no-trace]
```

- `output-path` (по умолчанию `extracted/<slug-rom-файла>/sounds/sound_map.json`) — только внутри
  `workspace/extracted/` (path-guard + symlink realpath), отчёт JSON (`.json`).
- ROM берётся только из `workspace/` (`resolveExistingInsideWorkspace`).
- `--frames` 1..600 (по умолчанию 120), `--region ntsc|pal`, `--max-steps` 1..500000000
  (по умолчанию `max(1_000_000, frames * 1_000_000)`).
- `--sample-rate` 1000..192000 (по умолчанию 44100), `--max-trace-addresses` 1..1000000
  (по умолчанию 200000 уникальных адресов ROM).
- `--max-songs` 1..256 (по умолчанию 64; четверть слотов резервируется под SFX), `--max-patch-tables`
  1..256 (по умолчанию 64).
- `--music-ticks` 1..100000 (по умолчанию 3072), `--sfx-ticks` 1..10000 (по умолчанию 120) —
  длительность для парсинга музыкальных и 60Hz-треков (`0x6D`).
- `--no-trace` отключает эмулятор (только статические ссылки `code-map`, без PCM/трассы и WAV;
  несовместим с `--frames/--max-steps/--region/--sample-rate/--max-trace-addresses`).
- Артефакты пишутся рядом с отчётом (только внутри `workspace/extracted/`):
  `trace_audio.wav` (захваченный PCM трассы) и `midi/*.mid` для найденных GEMS-песен без 60Hz-трека.

Примеры:

```bash
node dist/index.js sound-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js sound-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/sounds/sound_map.json --frames 300
node dist/index.js sound-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/sounds/sound_map_static.json --no-trace
```

## API

```ts
import {
  analyzeRomSoundMap,
  validateSoundMapReport,
  parseSoundMapReport,
  parseSoundMapReportJson,
  stringifySoundMapReport,
  computeSoundMapHash,
  SoundMapValidationError,
} from "@ai-gen-reverser/extractor/core/sound-map.js";

const { report, artifacts } = analyzeRomSoundMap(romBytes, {
  frames: 120,
  region: "ntsc",
  maxSteps: 120_000_000,
  maxSongs: 64,
  maxPatchTables: 64,
  musicDurationTicks: 3072,
  sfxDurationTicks: 120,
  audioSampleRate: 44100,
  maxTraceAddresses: 200_000,
});
// report — SoundMapReport (schemaVersion: 1, format: "sound-map")
// artifacts — [{ path, format: "wav" | "midi", bytes: Buffer }]
```

Опции `trace: false` отключает эмулятор аналог `--no-trace`. `inputFrames` пробрасывается в
`runM68kEmulator` (например, для сценария с нажатиями).

`computeSoundMapHash` — SHA-256 канонического JSON отчёта. `parseSoundMapReportJson` бросает
`SoundMapValidationError` (список путей/причин).

## Отчёт (`SoundMapReport`, zod `.strict()`)

- `schemaVersion: 1`, `format: "sound-map"`, `source { engine, version }`,
  `rom { size, sha256 }`, `config` (все нормализованные опции).
- `driver` — результат `detectSoundDriver(rom)` (`GEMS`/`SMPS`/`custom`/`unknown`, confidence,
  mode, `romAddress`/`hexRomAddress`, `size`/`romSize`, `compression`, `evidence`).
- `trace` — сводка прогона: `frames`, `steps`, `stopReason`, `z80Steps`, `z80Halted`,
  `z80UnsupportedOpcodes`, `z80RomReads`, `uniqueRomReadAddresses`, `truncated`, `bankWrites`,
  `z80RamZ80Writes`, `z80Ram68kWrites`, `ymRegisterWrites`, `psgWrites`,
  `romReadRanges[] { start, end, byteLength, distinctAddresses, reads }` (смежные прочитанные
  адреса ROM слиты в диапазоны; при `trace:false` — `stopReason: "disabled"` и пустые поля).
- `staticReferenceCount` — число ROM-ссылок из `code-map` (кандидаты без трассы).
- `audio` — сводка захваченного PCM: `captured`, `sampleRate`, `channels: 2`, `frames`, `bytes`,
  `sha256`, `peak`, `rms`, `silent` (`peak === 0`).
- `summary` — агрегаты (`songCount`/`musicSongCount`/`sfxSongCount`,
  `patchTableCount`/`fmTableCount`/`psgTableCount`/`dacTableCount`/`dacSampleCount`,
  `traceReadRangeCount`, `z80RomReads`, `uniqueRomReadAddresses`, `audioActive`,
  `artifactCount`/`midiArtifactCount`/`wavArtifactCount`), проверяются `superRefine`.
- `songs[]` — найденные GEMS-песни:
  - `id` (`song_0x<BANK>_<songId>`), `kind` (`music` без 60Hz-флага / `sfx` с треком `0x6D`),
    `bankAddress`/`hexBankAddress`, `songId`, `headerAddress`/`hexHeaderAddress`,
    `trackCount`, `noteCount`, `programChangeCount`, `durationTicks`, `durationSeconds`,
    `frameClock`, `tempoEventCount`;
  - `tracks[] { index, startAddress/hexStartAddress, noteCount, programChangeCount,
    usesFrameClock, stoppedAtTick }`;
  - `references[]` (`static-ref` из `code-map` и/или `trace-read` по банку/заголовку с числом
    прочитанных адресов/чтений), `evidence[]`, `confidence` (`high` — static-ref + трасса,
    `medium` — что-то одно), `midiArtifact` (путь `midi/*.mid` или `null` для `sfx`).
- `patchTables[]` — найденные GEMS-таблицы:
  - `id` (`patch_<fm|psg|dac>_0x<ADDR>`), `kind`, `address`/`hexAddress`, `recordCount`,
    `summary` (`fmPatchCount`/`dacPatchCount`/`psgPatchCount`/`specialModePatchCount`/
    `skippedPatchCount`; `psgInstrumentCount`/`psgEnvelopeStepCount`; `dacSampleCount`/`dacTotalBytes`),
  - `dacSamples[] { index, dataAddress/hexDataAddress, length, rate, traceReadAddresses }` (только `dac`),
  - `references[]`, `evidence[]`, `confidence`.
- `artifacts[] { path, format: "midi"|"wav", bytes, sha256, songId }` — пути относительно каталога
  отчёта; `wav` — `trace_audio.wav`, `midi` — по песне.
- `warnings[]` — предупреждения парсеров/эмулятора/усечения трассы и пропущенные MIDI-артефакты.

## Как работает

1. **Драйвер.** `detectSoundDriver(rom)` без подсказки (авто-поиск Z80-образа, Kosinski-пробы,
   сигнатуры GEMS/SMPS).
2. **Статические кандидаты.** `analyzeRomCodeMap(rom, { fuzz: false })` даёт ROM-ссылки 68k-кода
   (`dataReferences`): указатели на банки песен и таблицы патчей (Dune: `0x0CF970`, `0x0F6363`,
   `0x0D02AE`, `0x0D0251`, `0x0C8160`, `0x0FE2B6`, `0x0FE185`, `0x0D06BF`).
3. **Трасса.** `runM68kEmulator` (`exceptionMode: "vector"`, `captureAudio: true`,
   `cyclesPerFrame`, `maxFrames`, `maxSteps`, `soundTrace: { maxRomReadAddresses }`). Новый
   `soundTrace` в `GenesisSound` считает чтения Z80 из окна `0x8000-0xFFFF` с учётом 9-битного
   банка и зеркалирования ROM, а также записи в Z80 RAM/банк/регистры YM2612/PSG; счётчики и
   слияние в диапазоны — в `SoundTraceSummary` (возвращается в `result.soundTrace`).
4. **Кандидаты.** Объединение адресов статических ссылок и прочитанных Z80 адресов ROM.
5. **GEMS-парсеры.** Применяются, если `driver === "GEMS"` либо трасса содержит чтения Z80 из ROM
   (иначе для SMPS/неизвестного драйвера без трассы вероятность ложных совпадений высока, и
   добавляется warning). Песни: перебор кандидатов-банков с быстрой проверкой заголовка
   (`trackCount` 1..16, смещения треков в ROM), затем `parseGemsSong` + `assertMeaningfulGemsSong`;
   при наличии `0x6D` трека песня перепарсивается с `sfxDurationTicks` и помечается `sfx`. Таблицы:
   быстрая проверка первого offset'а, затем `parseGemsPatchTable`/`parseGemsPsgTable` (PSG не
   пробуется, если таблица уже разобрана как FM; FM не принимается, если не разобрано ни одной
   записи) и `parseGemsDacTable`. Адрес, разобранный как банк песен, исключается из таблиц
   патчей; адрес, разобранный как FM/PSG-таблица, не пробуется как DAC.
6. **Отбор и артефакты.** Песни ранжируются по «музыкальность → число нот → evidence», с квотой
   под SFX; таблицы — по confidence/статике. PCM кодируется в WAV через `encodeWavPcm16`,
   MIDI — через `buildMidiFromGemsSong` (60Hz-песни MIDI не получают).
7. **Валидация.** Отчёт проверяется `soundMapReportSchema` (`superRefine`: согласованность
   `summary`, ссылки артефактов, диапазоны трассы, суммы счётчиков таблиц).

## Ограничения

- Это **не диагностика достоверности** GEMS-структур, а кандидаты с evidence/confidence на основе
  существующих парсеров (как `data-map`): таблицы/песни требуют последующей проверки (10.5–10.6).
- Трасса Z80 видит только чтения через банковое окно `0x8000-0xFFFF`; данные, предзагруженные
  68k в Z80 RAM (например, часть патчей), в ROM-диапазоны не попадают, но статические ссылки
  `code-map` их покрывают.
- Без `--frames` достаточной длины (Dune: музыка начинает читаться после ~600 кадров) трасса может
  быть пустой/тихой; структуры всё ещё находятся по статическим ссылкам, но confidence ниже.
- MIDI-артефакты не разворачивают YM2612-патчи; SFX/60Hz-треки MIDI не получают. WAV трассы —
  захват встроенного приближённого синтезатора, не эталон оракула.
- `audio`/WAV зависят от длины и региона прогона; для `--no-trace` PCM отсутствует.
- Синтетические фикстуры и golden-данные — в `tests/sound-map.test.ts` (байты реальных ассетов
  не коммитятся); проверка Dune — `skipIf(!duneAvailable)`.
