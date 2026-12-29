# Шаг 16.4: звук ремейка из sound-map (треки, SFX, сцены, bindings)

- **Дата:** 2026-12-29
- **ROM:** `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen` (1 048 576 байт, SHA-256 `b1bbe73186e0902fa8b2db0f227bf306e3d6a80fe592f927d1aa9d60c0f335ba`); байты ROM/ассетов в отчёт и git не входят
- **Окружение:** Node.js 22.23.4, локальные gitignored артефакты `workspace/extracted/`

## 1. Реализация

- **Контракты:** `packages/contracts/src/remake-audio.ts` — конфиг `remake.audio`
  (`soundMap` опции `analyzeRomSoundMap`, `tracks`/`sfx` по стабильным id sound-map
  `song_0x..._N`, `scenes`, `cues`, звуковые `bindings`), манифест `remake_audio.json`
  v1 (`schemaVersion: 1`, `format: "remake-audio"`, треки/SFX/сцены/cues/bindings/
  warnings с проверкой уникальности id, safe-путей MIDI и формы привязок);
  `remake-pack.ts` — `audio.cues` (валидация ссылок на `audio.sfx[]`), `types.ts` —
  `GameRemakeConfig.audio`.
- **Extractor:** `services/extractor/src/core/remake-audio.ts` — `extractRemakeAudio`:
  валидирует конфиг, получает отчёт `analyzeRomSoundMap` (или переданный `soundMap`),
  проверяет существование песен и kind (`tracks` — `music`, `sfx` — `sfx`), переводит
  песни в `sounds.music/sfx` поверх существующей секции `sounds` (патчи обязательны),
  собирает единый SoundBank (`buildSoundBankFromConfig`, компактный JSON), пишет MIDI
  музыкальных треков (`convertGemsSongToMidi`, ошибка MIDI — warning без потери трека),
  проверяет ссылки сцен/cues/bindings по объединённому набору id и пишет
  `sounds/remake_audio.json`. `extract-all` запускает секцию при наличии `remake.audio`
  после графики, ошибка даёт `failed=true`/код 1.
- **Builder:** `services/builder/src/remake-export.ts` читает `sounds/remake_audio.json`
  (битый манифест/чужой `game` — warning), экспортирует треки как MIDI (или
  `format: "soundbank"` без MIDI) и SFX на SoundBank, применяет `scenes` к
  `scene.music` после создания всех сцен, фильтрует `cues` по `audio.sfx[]` и пишет
  `pack.bindings` (ссылки проверяются по итоговым трекам/SFX; `buildBasePackFromRemakePack`
  переносит их в `base.markup.bindings`).
- **Runtime/generic-адаптер:** `GameSliceAudio` получил `selectMusic`/`briefingMusic`/
  `victoryMusic`/`defeatMusic`; `services/studio/src/games/generic.ts` берёт музыку
  сцен (`title/menu/select/briefing/hud/level/victory/defeat`) и SFX-события из
  `pack.audio.cues`; `GameRuntime` выдаёт `music`-события при переходах фаз
  (fallback меню/выбора/брифинга на предыдущую музыку) и `victoryMusic`/`defeatMusic`
  вместе с `victorySfx`/`defeatSfx`; `main.ts` применяет их через
  `PresentationBindings.resolveTrackId/resolveSfxId`.
- **Studio:** типы правок `binding-set` (stable id, kind, targetId, sourceId,
  description) и `binding-remove` создают слой `layer:studio-bindings`
  (`kind: "bindings"`); `applyStudioProjectPreview` применяет слой `bindings` к
  `pack.bindings` (валидация ссылок через `parseRemakePack`); `studio-workspace.ts`
  отдаёт `tree.data.sound.bindings[]`; `#editor-sound` показывает список привязок и
  формы `binding-set`/`binding-remove` + новую привязку (`studio-client-source.ts`);
  `studio-assistant.ts` (промпт/схема/контекст) и `scripts/mcp-browser.mjs` обновлены.
- **Dune (`workspace/games-configs/dune.json`):** `remake.audio` со статическим
  sound-map (`trace: false`, `maxSongs: 256`, `maxPatchTables: 32`), 4 трека
  (`missionTheme` — `song_0x0F6363_1`, `combatTheme` — `_12`, `victoryTheme` — `_6`,
  `defeatTheme` — `_4`), 8 SFX (`sfxSelect`..`sfxUnitReady`, `_20`..`_27`, патчи
  `mission`, 120 тиков), привязка сцен `menu`/`house-select`/`briefing` →
  `missionTheme`, `hud` → `combatTheme`, `victory` → `victoryTheme`, `defeat` →
  `defeatTheme` (`title` — `mainTheme`), `cues` (`start/shot/hit/enemyDown/victory/
  defeat` → `sfxConfirm/sfxAttack/sfxHit/sfxExplosion/sfxUnitReady/sfxCancel`).
  Число новых треков ограничено четырьмя, SoundBank пишется компактным JSON: пак
  остаётся в бюджете headless-теста реального Dune (< 3 МБ кода; см. ниже).
- **Документация:** `knowledge/remake-audio.md` (+ `knowledge/README.md`),
  `knowledge/bindings.md`, `knowledge/browser-remake.md`, `docs/architecture.md`,
  `ROADMAP.md`; `tests/remake-audio.test.ts` (контракты, синтетическое извлечение и
  негативы, Dune-извлечение, Builder-экспорт, Studio `binding-set`/`binding-remove` +
  UI, `GameRuntime`/generic-адаптер, preview-слой bindings).

## 2. Локальная проверка Dune

- `extractRemakeAudio` по Dune-конфигу (статический sound-map): 4 трека + 8 SFX +
  4 MIDI; `remake_audio.json` без предупреждений; SoundBank содержит `mainTheme`,
  новые треки и SFX, 2 набора патчей (`title`, `mission`).
- `exportRemakePack({ game: "dune" })`: `audio.tracks` — 5 (`mainTheme` + 4 новых),
  `audio.sfx` — 10 (`titleCue`, `missionSelect`, 8 новых), `scenes`:
  `title=mainTheme`, `menu/house-select/briefing=missionTheme`, `hud=combatTheme`,
  `victory=victoryTheme`, `defeat=defeatTheme`; `audio.cues` заполнены;
  `assets/sounds/sound_bank.json` — 1 067 249 байт (компактный JSON), предупреждений
  секции `remake_audio` нет (всего 30 предупреждений сборки, как и до шага).
- `tests/remake-validation.test.ts` (реальный Dune-пак, локально): проходит, включая
  лимит `headless.code.length < 3 000 000`.

## 3. Гейты (main перед ревью)

- `npm test`: 103 файла passed / 1 skipped; 1257 тестов passed / 17 skipped (включая
  `tests/remake-audio.test.ts` — 10 тестов и локальный Dune-тест).
- `npm run typecheck`: pass; `npm run build`: pass; `npm run check:boundaries`: 14/14;
  `npm run docs:check`: `docs/cli.md is up to date`.
- `npm run test:e2e`: 2 файла / 11 тестов passed (Playwright Chromium).

## 4. Процесс

- **Ревьюер:** APPROVE (P0/P1 нет; P2 1–4 и дубль `splitStableId` исправлены сразу,
  добавлены тесты Builder-негативов, generic-адаптера и удаления последней привязки).
- **Аудитор:** P0/P1 нет (`docs/process/audit-opencode-20261229-174029.md`); P2 1–5
  исправлены сразу: фильтр `kind === "sound"` в `studio-workspace.ts`, warning на
  дубли SFX (кроме ожидаемого совпадения с тем же SoundBank), актуализированы числа
  отчёта, `relativePathSchema` переиспользует `isSafeRemakeAssetPath`, добавлены
  верхние границы `tracks/sfx/scenes` (128/256/256), новые негативные тесты
  (`extractRemakeAudio` без `sounds.patches`, коллизия snake_case MIDI, удаление
  последней привязки).
- **Безопасность:** P0/P1 нет (`docs/process/security-opencode-20261229-174536.md`);
  P2-1 (`outputDir` path-guard библиотечного API) перенесён в `docs/tech-debt.md`
  (TD-134), P2-2 (тест фильтра незвуковых bindings и экранирования `description`)
  и P2-3 (сужение `binding-set` до `kind: "sound"` в `studio-edit.ts` и
  `scripts/mcp-browser.mjs`) закрыты и подтверждены повторной проверкой; пробелы
  тестов — TD-135.

## 5. P2-триаж (ревьюер/аудитор/безопасность)

- **Исправлено сразу:** P2 ревьюера (упрощён `titleMusic`, UI звукового редактора
  ограничен `sound`, типизирован `StudioBindingItem.kind`, `stableId`-regex в
  MCP-схеме, общий `splitRemakeAudioId`); P2 аудитора (фильтр bindings, warning дублей
  SFX, `isSafeRemakeAssetPath`, лимиты конфига, числа отчёта, тесты extractor/удаления
  привязки); P2 безопасности (тест фильтра/экранирования, сужение `binding-set` до
  звуковых).
- **Вынесено в реестр:** TD-134 (`extractRemakeAudio` outputDir/symlink path-guard
  библиотечного API), TD-135 (пробелы тестов: MIDI warning, Builder fallback/native/
  SFX без SoundBank, fallback музыки фаз, `extract-all` CLI при ошибке `remake.audio`,
  лимиты конфига, `track:`→`sfx:` и дубли SFX).
