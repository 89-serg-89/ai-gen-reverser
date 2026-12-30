# Ввод, регионы, SRAM, save states и reset (Этап 12.3)

Документ фиксирует браузерно-безопасные модули Runtime и их интеграцию в HLE/эмулятор Extractor.
Все новые модули детерминированы, без Node-builtins и без DOM.
Протокол/формат реализованы по документации железа (MK-1653-50 и карта памяти Genesis);
поведение сверено с открытым исходником Genesis Plus GX (dev-only эталон, см. `knowledge/oracle.md`),
код эталона в продукт/пакеты не переносился.

## Ввод: клавиатура/геймпад 3/6 кнопок

### Runtime (`packages/runtime/src/remake/input.ts`)

- `InputState` хранит 12-битную маску: прежние 8 бит (`up/down/left/right/a/b/c/start`) сохранены
  без изменения значений, добавлены `x` (1<<8), `y` (1<<9), `z` (1<<10), `mode` (1<<11)
  (`INPUT_X/Y/Z/MODE`, `INPUT_MASK_ALL = 0x0fff`, `INPUT_MASK_BASE = 0xff`).
- `GameRuntime`/SDK/хуки по-прежнему видят только младшие 8 бит (`inputMask & 0xff`), поэтому
  старые replay/контракты не ломаются.
- Клавиатура: добавлены `KeyV → x`, `KeyB → y`, `KeyN → z`, `KeyM → mode` (остальные клавиши
  прежние; `KeyQ` намеренно не занята).
- W3C Gamepad: прежние `0→A, 1→B, 2/3→C, 9→Start`, d-pad/оси; добавлены `4→X, 5→Y, 6→Z, 7→Mode`.

### Модель геймпада Genesis (`packages/runtime/src/core/genesis-controller.ts`)

- Раскладка `GENESIS_PAD_BUTTON` совпадает с битовой раскладкой Genesis Plus GX:
  `U=0x001, D=0x002, L=0x004, R=0x008, B=0x010, C=0x020, A=0x040, Start=0x080,
  X=0x100, Y=0x200, Z=0x400, Mode=0x800`.
- `genesisPadButtonsFromInputMask()` / `inputMaskFromGenesisPadButtons()` переводят маску
  `InputState` в раскладку геймпада и обратно.
- `GenesisControllerPad` реализует TH-протокол MK-1653-50 (логика `gamepad_read/write` GPGX):
  - `writePort(dataRegister, controlRegister)` — TH является выходом при `control & 0x40`,
    уровень берётся из бита 6 регистра данных; 6-кнопочный пад увеличивает счётчик фаз на
    переходе TH `0→1` (пока `counter < 8`), 3-кнопочный — нет;
  - `read()` — активный-low байт порта данных (`TH=1`: `?1CBRLDU`; `TH=0`: `?0SA00DU`;
    третья низкая фаза 6-кнопочного: `?0SA0000`; четвёртая высокая: `?1CBMXYZ`;
    четвёртая низкая: `?0SA1111`; D7 не подключён = 0);
  - `onFrame()` — через 25 кадров без TH-переключений сбрасывает счётчик (аналог
    `gamepad_refresh` GPGX);
  - `state()`/`loadState()` — сериализуемое состояние пада (валидация типа/чётного счётчика).
- Ограничения: не моделируются 172-тактовые задержки переключения TH-направления
  (`gamepad_end_frame`/Latency) и «сырые» тайминги I/O-чипа; `onFrame()` вызывается на границах
  кадров (в HLE и эмуляторе).

### Интеграция в HLE и эмулятор

- `HleInputFrame.controller1..3` и `EmulatorInputFrame.controller1..3` принимают:
  - число — прежний сырой байт порта (поведение полностью сохранено, TH игнорируется);
  - объект `{ inputMask, type?: "3-button" | "6-button" }` — структурированный геймпад
    (маска `InputState`, по умолчанию `3-button`).
- В `GenesisHleSystem` и `GenesisMemory` добавлены регистры портов: данные `0xA10003/05/07`
  и управление `0xA10009/0B/0D`; записи обновляют `GenesisControllerPad`, чтение данных идёт из
  пада (если контроллер структурированный) либо из `controllerState` (сырой байт). Word/long
  записи обрабатываются побайтово.
- `summary()` HLE/эмулятора по-прежнему отдаёт `controllerState` (сырые байты); для
  структурированных падов на границе кадра туда записывается прочитанный байт порта
  (TH на этот момент), поэтому `summary()` и `HardwareTrace.input` не остаются нулями, но
  TH-пульсации внутри кадра в трассу не попадают; сами пады доступны через `controllerPads`.
- `EmulatorStateTool` (`emulate_m68k`) принимает в `inputFrames` как числа, так и объекты
  `{ inputMask, type? }` и поддерживает `includeSramMemory`.
- `RemakeMemory.applyInputFrame` (для `RemakeLogicRuntime`/логических ROM) трактует объект
  `{ inputMask }` как тот же логический байт, что и `GameLogicBridge.applyInput`:
  `inputMask & 0xff` в `controllerState` (без active-low/TH-преобразования); некорректные
  значения отклоняются ошибкой.

## Регионы NTSC/PAL (`packages/runtime/src/core/genesis-region.ts`)

- `GenesisRegion = "ntsc" | "pal"`, `GENESIS_CYCLES_PER_LINE = 488` — номинальная
  константа 12.3 (совместимость); фактическая сетка GPGX: 3420 MCLK/строка, 68k = MCLK/7.
- `GENESIS_NTSC_CYCLES_PER_FRAME = 128006` (`ceil(262×3420/7)`),
  `GENESIS_PAL_CYCLES_PER_FRAME = 152923` (`ceil(313×3420/7)`);
  `lineBoundaryCycles(line) = ceil(line * 3420 / 7)` — границы строк для региональной
  сетки (этап 12.6). Явно заданный `cyclesPerFrame` сохраняет прежнюю floor-сетку стендов.
- Старт CPU в кадре 0 как в GPGX `gen_reset`: `GENESIS_NTSC_RESET_CYCLES = 112066`,
  `GENESIS_NTSC_RESET_REFRESH_CYCLES = 112128`, `GENESIS_PAL_RESET_CYCLES = 123792`,
  `GENESIS_PAL_RESET_REFRESH_CYCLES = 123904`.
- `cyclesPerFrameForRegion()`, `linesPerFrameForRegion()`, `nominalFpsForRegion()` (NTSC ≈59.92,
  PAL ≈49.76 по точной сетке).
- Значения по умолчанию:
  - `GenesisVdp({ region })` — `cyclesPerFrame` зависит от региона; региональная сетка
    использует ceil-границы, VDP-фазу `vblank-first` и геометрию кадра с лагом 1 кадр
    (`frameStart: "vblank"`); явный `cyclesPerFrame` без опции фазы — прежний `active`;
  - `GenesisHleSystem({ region })` — `cyclesPerFrame` по региону (передача
    `cyclesPerFrame` вручную по-прежнему возможна; тогда фаза VDP `active`), звук получает
    тот же `cyclesPerFrame`;
  - `runM68kEmulator({ vdpRegion })` — `cyclesPerFrame` по региону (если не задан явно),
    `GenesisMemory` и его звук получают этот же тайминг (модель тактов `M68kState` — прежняя
    приближённая; точные такты — у скомпилированных ядер/HLE).
- Ограничение: музыкальный sample-rate в `GenesisAudioHardware` использует рациональный
  коэффициент тактовой NTSC M68k (`53693175/7 Гц`); для PAL он даёт отклонение порядка 0.9%
  по частоте сэмплов (сам `cyclesPerFrame` PAL учитывается в длительности кадров).

## SRAM (`packages/runtime/src/core/genesis-sram.ts`)

- Заголовок ROM (как в Genesis Plus GX `sram_init`):
  - `0x1B0..0x1B1` — `"RA"` (0x52,0x41) — наличие backup RAM; без явного `"RA"` SRAM не
    создаётся (эвристики/исключения GPGX для битых заголовков не применяются);
  - `0x1B2` — конфигурация (`%1x1yz000`); биты `4..3` дают метаданные типа
    `both`/`even`/`odd`/`unknown`;
  - `0x1B3` — `%abc00000` (тип памяти; в модели считается SRAM при наличии `"RA"`);
  - `0x1B4..0x1B7` — start (24 бита), `0x1B8..0x1BB` — end (24 бита).
- Нормализация диапазона: `start >= 0x800000` → `0x200000..0x20FFFF`; `start == 0xFF0000`
  (внутренняя RAM) → SRAM отключён; `start > end` или диапазон ≥64 КБ → `end = min(0x3FFFFF,
  start + 0xFFFF)`; вне `0x200000..0x3FFFFF` → `null`.
- `GenesisSram`: массив 64 КБ, инициализируется `0xFF`; индекс байта — `address & 0xFFFF`
  (как в GPGX); `contains()`, `read8()`, `write8()`, `writes`, `summary()`,
  `toSnapshot()/loadSnapshot()` (полный 64 КБ base64 + SHA-256, проверка диапазона/типа/хеша),
  `resetForPowerOn()` (только явный power-on, не `reset()` системы).
- Приоритет в памяти: SRAM-диапазон проверяется раньше ROM-зеркала (ROM 2–4 МБ часто перекрывает
  `0x200000..0x3FFFFF`). `isMapped()` учитывает SRAM. DMA-чтение (`dmaRead16`) видит SRAM.
- HLE: `GenesisHleSystem.sram` (`GenesisSram | null`), `summary().sram` — сводка
  (`present, startAddress, endAddress, type, usedBytes, writes, sha256`).
- Эмулятор: `GenesisMemory.sram`, опция `includeSramMemory: true` у `runM68kEmulator` добавляет
  в результат `sramMemory { startAddress, endAddress, type, dataBase64, sha256 }`.
- Ограничения: тип even/odd хранится только как метаданные (доступ не маскируется по чётности);
  flash/EEPROM и авто-детект для игр без `"RA"` не реализованы. `loadSnapshot()` валидирует
  диапазон/тип/размер base64/SHA-256 и обнуляет счётчик `writes`; `sramMemory` в результате
  эмулятора появляется только при `includeSramMemory: true` и наличии `"RA"`.

## Save states (`packages/contracts/src/remake-save-state.ts`)

- Формат `remake-save-state` v1 (`schemaVersion: 1`), zod-схема `remakeSaveStateSchema`:
  `game, phase, frame, timeMs, phaseTimeMs, missionTimeMs, prevInputMask, nextProjectileId,
  totalEnemiesAtStart, totalCollectiblesAtStart, defeatReason, camera, playerId, variables,
  entities[], projectiles[]` — полное состояние `GameRuntime`, включая все поля сущностей
  (статы, таймеры, HP/позиция/флаги) и снарядов.
- Валидация: `validateRemakeSaveState`/`parseRemakeSaveState`/`parseRemakeSaveStateJson`
  (JSON-ошибки оборачиваются в `RemakeSaveStateValidationError`), `stringifyRemakeSaveState`;
  ключи `variables`/`stats` проверяются на безопасный идентификатор и запрет
  `__proto__`/`constructor`/`prototype`; проверяются уникальность `entity.id`/`projectile.id`,
  существование `playerId` в сущностях и `ownerId` снаряда среди сущностей, `prevInputMask`
  в 0..255.
- `GameRuntime.saveState()` → валидированный снимок; `GameRuntime.loadState(state)` проверяет
  игру и загружает состояние без переигрывания; `reset()` сбрасывает прогресс и возвращает
  события перехода `boot → title`.
- Ограничения: это сейв состояния игрового рантайма ремейка; аппаратные save states
  (CPU/звук/VDP-полный снимок) и UI/локальное хранилище по-прежнему не входят. CPU-рантайм
  точной копии (`NativeCoreSession`, 12.4) подключён к браузеру (сцена `native`/`?mode=fidelity`);
  его аппаратный save state — отдельная будущая задача (см. `knowledge/native-scenes.md`).
  `GameRuntime.loadState()` не переигрывает музыку/SFX (события не эмитятся); внешнее
  состояние хуков/модов сохраняется на их стороне и не входит в снимок.

### Этап 18.1: кампания на открытой логике в `remake-save-state`

- Тот же формат `remake-save-state` v1 (`schemaVersion: 1`) получил вариант кампании:
  `remakeCampaignSaveStateSchema` (`engine: "open-logic"`, `game`, `frame`, `timeMs`,
  `session: openLogicSessionStateSchema`, `progress: campaignProgressSchema`, `finale`,
  `finaleHouseId`), `.strict()`. Legacy-документ `GameRuntime` (`remakeSaveStateSchema`)
  не изменён (`engine` отсутствует), прежние сейвы валидны.
- `openLogicSessionStateSchema` (`contracts/open-logic.ts`) хранит `rules`,
  `OpenLogicState` (включая сущности/производство/спавны/скрипты/переменные/сообщения),
  `previousInputMask` (0..255), `levelFrame`, `nextProductionSeq/nextBuiltSeq/nextSpawnSeq`
  и `incomeAccumulators` (≤128 ресурсов, целые ≥0 ≤ `MAX_SAFE_INTEGER`).
  `OpenLogicSession.exportSessionState()/importSessionState()` валидируют снимок,
  проверяют совпадение `rules`, существование миссии и соответствие `optionIndex`/
  `missionIndex` → `missionId`, типы сущностей и ресурсы накопителей; кэш путей
  пересчитывается. `OpenLogicCampaign.saveState()/loadState()` дополнительно
  проверяют `game`, нормализуют прогресс по модели, отклоняют финал без
  `finaleReached` и миссию, заблокированную прогрессом; прогресс домов —
  `houses.<id> { houseId, completedMissions[], unlockedMissionIndex, finaleReached }`.
  `loadState` атомарен: сессия импортируется до присваивания прогресса, чтобы
  отклонённый сейв не оставлял частичных изменений. Верхние границы:
  `frame ≤ 1e9`, `timeMs/phaseTimeMs/missionTimeMs ≤ 1e12` (`REMAKE_SAVE_STATE_MAX_*`,
  `OPEN_LOGIC_MAX_MISSION_TIME_MS`); счётчики id сессии (`next*Seq ≤ 1e9`) в
  `OpenLogicSession.takeSequence` закольцовываются на 1, поэтому экспорт остаётся
  валидным и после границы.
- `parseRemakeSaveState`/`validateRemakeSaveState` по-прежнему разбирают только
  legacy `GameRuntime`; для кампании — `parseRemakeCampaignSaveState`/
  `validateRemakeCampaignSaveState`/`parseRemakeCampaignSaveStateJson`/
  `stringifyRemakeCampaignSaveState`; `parseRemakeSaveStateDocument` (используется
  `contract-migrations`) выбирает вариант по полю `engine`. Ошибки формы —
  `RemakeSaveStateValidationError` (включая `JSON parse error`).
- Браузерный `main.ts` в режиме кампании (`pack.gameModel`) отдаёт
  `remake-save-state` кампании через `__remakeDebug.saveState/loadState`; без
  `gameModel` — прежний снимок `GameRuntime`. Контракт `__remakeDebug.loadState`
  одинаков для обоих режимов: `true` при успехе, `false` при ошибке
  валидации/чужой игре (текст — `getLastLoadError()`); headless-заглушка отдаёт
  `false`/`null` (TD-50 закрыт). Подробности кампании — `knowledge/open-logic.md`.

## Reset

- `GenesisHleSystem.reset()`: очищает RAM, VDP (`vdp.reset()`), звук (`sound.reset()`),
  контроллеры/регистры портов, IRQ (`interrupts.clearAll()`), таймеры (`timers.reset()`),
  счётчики I/O/ROM-writes, `cycles/frame/romWrites`, снятые кадры; **SRAM сохраняется**;
  заново применяется `inputFrames[0]`.
- `GenesisMemory.reset()`: очищает RAM/VDP/звук/контроллеры/регистры/счётчики I/O; SRAM
  сохраняется.
- `GameRuntime.reset()`: сбрасывает фазу/время/камеру/сущности/снаряды/переменные/кулдауны
  ввода и возвращает события `boot → title` (хуки `phase:enter` вызываются как при `boot()`).

## Тесты

- `tests/input-regions-saves.test.ts`: регионы/тайминг VDP-HLE-эмулятора (вкл. PAL-звук);
  12-битный ввод, клавиши/геймпад 3/6 кнопок; TH-протокол 3- и 6-кнопочного пада
  (+ таймаут/state round-trip); HLE/эмулятор структурированного пада, наследование регистров
  порта при переходе «сырой байт → пад», 68k TH-пульсации и `HardwareTrace.input`; детект/
  round-trip SRAM и негативы `loadSnapshot`; HLE/эмулятор SRAM (приоритет над ROM, word/long,
  68k-код, `includeSramMemory`); reset HLE (вкл. повторное применение `inputFrames[0]`) и
  эмулятора с сохранением SRAM; `RemakeMemory.applyInputFrame` со структурированным объектом;
  save/load/reset `GameRuntime` (pause, json round-trip) и негативы валидации (формат, игра,
  опасные ключи, дубли id, ссылки `playerId`/`ownerId`, `prevInputMask`).
- `tests/emulator-state-tool.test.ts`: `emulate_m68k` со структурированным `inputFrames`,
  `includeSramMemory`, PAL-регионом и негативами валидации параметров.
- `tests/boundaries.test.ts`: новые модули Runtime без Node-builtins и DOM/Node-глобалов,
  контракт save state в `contracts` без Node-зависимостей, SRAM/контроллеры/регионы
  принадлежат Runtime, Extractor использует их через подпути пакета.

### Этап 12.6: точные региональные границы и сброс

- `GenesisVdp` для региональной сетки считает границу строки `ceil(line*3420/7)`; в
  `vdp-state` v1 валидация `cyclesIntoLine` использует ту же формулу (для явного
  `cyclesPerFrame` — floor). `cyclesPerLine = ceil(cyclesPerFrame/linesPerFrame) = 489` для NTSC.
- `runM68kHle`/`NativeCoreSession` при региональной сетке стартуют CPU на такте
  `GENESIS_*_RESET_CYCLES` внутри кадра 0 и инициализируют `refreshCycles` порогом
  `GENESIS_*_RESET_REFRESH_CYCLES`; кадр 0 не получает VINT (GPGX начинает с vblank-фазы).
  При явном `cyclesPerFrame`/кастомных таймерах/ custom `entryPoint` сдвиг не применяется.
