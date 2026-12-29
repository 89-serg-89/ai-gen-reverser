# Звук ремейка из sound-map (этап 16.4)

Звук ремейка собирается из отчёта `sound-map` (`knowledge/sound-map.md`) и становится
редактируемым Remake Pack: боевые треки и SFX попадают в `audio.tracks[]`/`audio.sfx[]`,
привязываются к сценам (`scenes[].music`) и событиям (`audio.cues`), а подмена
трека/SFX выбирается слоем Project `bindings`.

## Контракт (`packages/contracts/src/remake-audio.ts`)

- **Конфиг `remake.audio`** (`remakeAudioConfigSchema`, `.strict()`):
  - `soundMap?` — опции `analyzeRomSoundMap` (`trace`, `frames`, `region`, `maxSongs`,
    `maxPatchTables`, `musicDurationTicks`, `sfxDurationTicks`, `audioSampleRate`,
    `maxSteps`, `maxTraceAddresses`; пределы как у `sound-map`). По умолчанию трасса
    включена; для быстрого детерминированного извлечения из статических ссылок
    задают `trace: false`.
  - `tracks.<id> { song, title?, patches?, durationTicks?, loop? }` — музыкальный
    трек из sound-map (`song` — стабильный id вида `song_0x0F6363_1`, kind `music`).
  - `sfx.<id> { song, title?, patches?, durationTicks?, loop? }` — SFX (kind `sfx`);
    id не может одновременно быть в `tracks` и `sfx`.
  - `scenes.<sceneId> { music }` — привязка трека к сцене пака.
  - `cues? { start?, shot?, hit?, enemyDown?, victory?, defeat? }` — привязка
    SFX-событий игрового рантайма к id из `sfx`/`sounds.sfx`.
  - `bindings?[]` — начальные звуковые привязки (`kind: "sound"`, только
    `track:<id>→track:<id>` или `sfx:<id>→sfx:<id>`); попадают в `pack.bindings` и
    `base.markup.bindings`, дальше правятся Studio через слой Project `bindings`.
  - Ссылки `tracks`/`sfx`/`scenes`/`cues`/`bindings` проверяются на этапе извлечения
    по объединённому набору id (`sounds.music/sfx` + `remake.audio`).
- **Манифест `sounds/remake_audio.json`** (`remakeAudioManifestSchema`):
  `schemaVersion: 1`, `format: "remake-audio"`, `game`, `soundMap { driver, songCount,
  musicSongCount, sfxSongCount }`, `tracks[] { id, title?, song, bankAddress,
  songIdNumber, durationTicks, durationSeconds, loop, patches?, midiPath?, warnings[] }`,
  `sfx[] { id, title?, song, bankAddress, songIdNumber, durationTicks, durationSeconds,
  frameClock, loop, patches? }`, `scenes`, `cues?`, `bindings?`, `warnings[]`.
  Пути `midiPath` — безопасные относительные (`sounds/<file>.mid`).

## Extractor (`services/extractor/src/core/remake-audio.ts`)

`extractRemakeAudio(rom, { game, config, outputDir, soundsConfig?, soundMap? })`:

1. Валидирует `remake.audio`; берёт отчёт `analyzeRomSoundMap` (или переданный для
   тестов/повторного использования `soundMap`).
2. Находит выбранные песни по id, проверяет kind (`tracks` — `music`, `sfx` — `sfx`),
   переносит `bankAddress`/`songId`/`durationTicks` в `sounds.music/sfx` и объединяет
   с существующей секцией `sounds` игры (патчи `sounds.patches` обязательны).
3. Строит общий `SoundBank` (`buildSoundBankFromConfig`) и пишет `sounds/sound_bank.json`
   компактным JSON (старые треки/SFX и патчи сохраняются; отступы заметно раздували бы
   пак с несколькими треками).
4. Для каждого музыкального трека экспортирует MIDI
   (`convertGemsSongToMidi` → `sounds/<snake_id>.mid`); ошибка MIDI не теряет трек —
   записывается warning, а Builder возьмёт трек из SoundBank.
5. Пишет `sounds/remake_audio.json`; `extract-all` запускает шаг при наличии
   `remake.audio` после графики и до экспорта пака, ошибка даёт `failed=true`/код 1.

## Builder (`services/builder/src/remake-export.ts`)

Читает `sounds/remake_audio.json` (несовпадение `game`/битый JSON — warning и пропуск):

- `tracks[]`: копирует MIDI (`assets/sounds/<file>.mid`, `format: "midi"`) либо при
  отсутствии MIDI ссылается на `audio.soundBank` (`format: "soundbank"`); дубликаты id
  пропускаются с warning.
- `sfx[]`: добавляет `audio.sfx[]` на `audio.soundBank`.
- `scenes`: после создания всех сцен выставляет `scene.music = music` (неизвестная
  сцена/трек или native-сцена — warning).
- `cues`: фильтрует по существующим `audio.sfx[]` и пишет `pack.audio.cues`.
- `bindings`: проверяет ссылки по итоговым `audio.tracks[]`/`audio.sfx[]`, пишет
  `pack.bindings`; через `buildBasePackFromRemakePack` они попадают в
  `base.markup.bindings` (стабильные id для Project-слоя `bindings`).

## Runtime и generic-адаптер

- `remakeAudioSchema` получил необязательное `cues`; валидация `parseRemakePack`
  проверяет, что каждый cue ссылается на `audio.sfx[]`.
- `services/studio/src/games/generic.ts` переносит музыку сцен в
  `GameSliceAudio`: `titleMusic` (title), `menuMusic`, `selectMusic`,
  `briefingMusic`, `levelMusic` (hud/level), `victoryMusic`, `defeatMusic`; SFX-события
  берутся из `pack.audio.cues` (`startSfx`, `shotSfx`, `hitSfx`, `enemyDownSfx`,
  `victorySfx`, `defeatSfx`).
- `GameRuntime` (`packages/runtime/src/remake/game-runtime.ts`) при переходе фаз выдаёт
  события `music` с соответствующей музыкой (fallback меню/выбора/брифинга на
  предыдущую), а при победе/поражении — `victoryMusic`/`defeatMusic` вместе с
  `victorySfx`/`defeatSfx`. `main.ts` проигрывает их через `AudioEngine`, как и раньше,
  с учётом `PresentationBindings.resolveTrackId/resolveSfxId`.

## Studio: правка через слой `bindings`

- `StudioEdit` получил `binding-set { bindingId, kind, targetId, sourceId, description? }`
  и `binding-remove { bindingId }` (stable id). Правка создаёт/обновляет слой
  `layer:studio-bindings` (`kind: "bindings"`), change `targetId` — id самой привязки.
- `applyStudioProjectPreview` применяет слой `bindings` к `pack.bindings` (до
  валидации `parseRemakePack`), поэтому ошибка ссылки (неизвестный трек/SFX) сразу
  отклоняется как `StudioEditError`.
- `studio-workspace.ts` отдаёт `tree.data.sound.bindings[]`; `#editor-sound` рисует
  список привязок с формами `binding-set`/`binding-remove` и форму новой привязки
  (`studio-client-source.ts` собирает `StudioEdit`).
- `studio-assistant.ts` (промпт, JSON-схема ответа, контекст `audio.bindings`) и
  `scripts/mcp-browser.mjs` синхронизированы с новыми типами правок.
- В ремейке правка видна сразу после пересборки (`assembleRemakePack` проецирует
  markup+Project bindings в `pack.bindings`, Runtime подменяет id при воспроизведении).

## Dune (`workspace/games-configs/dune.json`)

- `remake.audio.soundMap { trace: false, maxSongs: 256, maxPatchTables: 32 }` — быстрый
  статический отчёт sound-map (GEMS-банки `0x0CF970`/`0x0F6363`).
- Новые треки из sound-map (патчи `mission`, 3072 тика, loop): `missionTheme`
  (`song_0x0F6363_1`), `combatTheme` (…_12), `victoryTheme` (…_6), `defeatTheme` (…_4);
  `mainTheme` остаётся из `sounds.music`. Банк ограничен 4 новыми треками, чтобы
  SoundBank/пак оставались в бюджете headless-теста реального Dune (< 3 МБ кода).
- SFX (120 тиков): `sfxSelect` (…_20), `sfxMove` (…_21), `sfxConfirm` (…_22),
  `sfxCancel` (…_23), `sfxAttack` (…_24), `sfxHit` (…_25), `sfxExplosion` (…_26),
  `sfxUnitReady` (…_27).
- Привязка к сценам: `menu`/`house-select`/`briefing` → `missionTheme`, `hud` →
  `combatTheme`, `victory` → `victoryTheme`, `defeat` → `defeatTheme`; `title` —
  `mainTheme` (`remake.titleMusic`).
- `cues`: `start` → `sfxConfirm`, `shot` → `sfxAttack`, `hit` → `sfxHit`, `enemyDown` →
  `sfxExplosion`, `victory` → `sfxUnitReady`, `defeat` → `sfxCancel`.
- Локальная проверка (`tests/remake-audio.test.ts`): извлечение даёт 4 трека + 8 SFX +
  4 MIDI, SoundBank содержит `mainTheme` и новые записи; `exportRemakePack` переносит
  треки/SFX/сцены/cues/bindings; Studio-правка `binding-set` меняет `pack.bindings` и
  результат `resolveTrackId`; `GameRuntime` выдаёт музыку фаз и SFX-cues.

## Ограничения

- Отбор песен опирается на кандидатов `sound-map` (статические ссылки без трассы могут
  содержать ложные банки; выбирайте id из отчёта, при необходимости с `trace: true`).
- `remake.audio` требует `sounds.patches` с таблицами FM/PSG/PCM; без патчей
  SoundBank не строится (ошибка извлечения).
- MIDI не создаётся для frame-clock песен; они остаются доступны как SoundBank-трек.
- `bindings` меняют только выбор трека/SFX при воспроизведении; музыку сцен/события
  логики они не переназначают (это `remake.audio.scenes`/`cues` и сам `pack.scenes`).
- Трек из MIDI-файла не несёт синтез в браузере: браузерный `AudioEngine` всегда играет
  запись из `sound_bank.json`; MIDI/ассет — для превью/совместимости.
