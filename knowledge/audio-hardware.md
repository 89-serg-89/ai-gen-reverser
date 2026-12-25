# Браузерное звуковое железо: YM2612 + PSG + DAC, AudioWorklet и HLE Z80 (Этап 12.2)

Звуковое железо Genesis перенесено в браузерный Runtime:
`packages/runtime/src/core/genesis-audio-core.ts` (самодостаточная фабрика
`createGenesisAudioCore`), `genesis-audio-hardware.ts` (обёртка, типы,
покадровая математика), `audio-worklet.ts` (AudioWorklet-процессор и клиент),
`sound-driver-hle.ts` (HLE Z80-драйвер). С этапа 12.4 Z80-интерпретатор и звуковая
подсистема HLE (`z80.ts`, `genesis-sound.ts`) также принадлежат Runtime; Extractor
оставляет тонкие реэкспорты `core/{ym2612,sn76489,z80,genesis-sound}.ts`, а
`genesis-sound.ts` Runtime использует то же железо `GenesisAudioHardware`.

## Модули и API

- `packages/runtime/src/core/genesis-audio-core.ts`:
  - `createGenesisAudioCore()` возвращает `{ Ym2612, Sn76489, GenesisAudioHardware }`.
    Фабрика **не ссылается на внешние модули** (только на типы, которые
    стираются при компиляции): её исходный код через
    `Function.prototype.toString()` встраивается в AudioWorklet, поэтому
    модели чипов и тракт в ворклете и в основном потоке — один и тот же код.
  - `Ym2612` — регистровая sample-based модель из этапа 9.4 (6 FM-каналов × 4
    оператора, 8 алгоритмов, feedback, TL, ADSR/EG, LFO, панорама, DAC на
    канале 6 через `0x2A/0x2B`, таймеры A/B, статус).
  - `Sn76489` — PSG (3 тона + шум, 10-битные периоды, 4-битный аттенюатор
    2 дБ/шаг, 15-битный LFSR; volume 15 = тишина).
  - `GenesisAudioHardware` — общий тракт: `ym`, `psg`, AC high-pass (~14 Гц),
    дробный аккумулятор сэмплов от тактов M68k, захват PCM (interleaved stereo
    Int16), очередь команд по абсолютным индексам сэмплов и поток DAC.
- `packages/runtime/src/core/genesis-audio-hardware.ts`:
  - Экземпляры `Ym2612`/`Sn76489`/`GenesisAudioHardware` (единая фабрика),
    константы `GENESIS_M68K_CLOCK_HZ = 53693175/7`, `GENESIS_DEFAULT_AUDIO_SAMPLE_RATE = 44100`,
    `GENESIS_DEFAULT_CYCLES_PER_FRAME = 128006`, `YM_*`/`PSG_*`.
  - `frameStartSample(frame, sampleRate?, cyclesPerFrame?)` и
    `samplesForCycles(cycles, sampleRate?)` — точная рациональная формула
    `floor(cycles * sampleRate * 7 / 53693175)`, совпадающая с аккумулятором
    железа; индексация сэмплов детерминирована при любой нарезке вызовов.
  - `pcmToBase64(pcm)`/`buildCapturedPcm(sampleRate, pcm)` — сериализуемый
    снимок захвата (`{ sampleRate, channels: 2, frames, bytes, pcmBase64, pcm }`).
  - `packages/runtime/src/core/genesis-sound.ts` (`GenesisSound`) использует `GenesisAudioHardware`:
    `sound.audio`, `sound.ym === sound.audio.ym`, `sound.psg === sound.audio.psg`,
    `sound.advanceFrame(frames)`, `sound.scheduleAudioCommands(commands)`,
    прежние `getCapturedPcm`/`getCapturedPcmSlice`/`getAudioCapture`/`summary()`.
    `getAudioCapture()` по-прежнему возвращает `null` при `captureAudio=false`.
- `services/extractor/src/core/{ym2612,sn76489}.ts` — реэкспорт значений и
  типов из `@ai-gen-reverser/runtime/core/genesis-audio-hardware.js`;
  `packages/runtime/src/core/genesis-sound.ts` (реэкспорт из Extractor с 12.4)
  оставляет Z80/handshake/ROM-окно/`soundTrace`, а синтез, фильтр и захват PCM
  делегирует `GenesisAudioHardware`.

## `GenesisAudioHardware`

```ts
new GenesisAudioHardware({
  sampleRate?: number,          // по умолчанию 44100
  cyclesPerFrame?: number,      // по умолчанию 128006 (NTSC); целое >= 1
  captureAudio?: boolean,       // вести буфер PCM (Int16 stereo)
  renderAudio?: boolean,        // синтезировать даже без захвата (AudioWorklet)
  ymClockHz?: number,           // такт YM2612 (по умолчанию 7 670 453 Гц)
  captureInitialCapacity?: number, // начальная ёмкость буфера в кадрах (4096)
});
```

- `advanceCycles(deltaCycles)` — продвигает железо на такты M68k. Аккумулятор
  хранит дробные единицы `deltaCycles * sampleRate * 7`, делитель
  `53693175`; при `renderAudio || captureAudio` на каждый целый сэмпл зовётся
  синтез (`ym.renderSample` + `psg.renderSample` → high-pass → clamp16). Без
  `captureAudio`/`renderAudio` сэмплы только считаются (чипы не тикают, как в 9.4).
  Конструктор валидирует явные `sampleRate > 0`, `ymClockHz > 0`,
  `captureInitialCapacity >= 1` (целое) и `cyclesPerFrame >= 1` (целое).
- `advanceFrame(frames = 1)` — `advanceCycles(frames * cyclesPerFrame)`;
  `frameStartSample(n)` равен числу сэмплов после `advanceFrame(n)` при
  `renderAudio/captureAudio` (проверяется тестами для разных нарезок).
- `renderSample()` / `renderBlock(count)` / `renderBlockInto(left, right, count?)`
  — покадрово-независимый рендер в Float32 (Int16/32768) с применением очереди
  команд перед каждым сэмплом (для AudioWorklet).
- `schedule(commands)` — добавляет команды и сортирует по `atSample`
  (устойчиво; `atSample` — абсолютный индекс сэмпла от начала работы железа).
  Команда применяется **перед** генерацией сэмпла с этим индексом; при
  `advanceCycles`/`advanceFrame` индекс — это `generatedSamples` (счётчик всех
  сгенерированных сэмплов, включая несохранённые), при `renderBlock` — тот же
  счётчик. `clearCommands()`, `pendingCommands`, `hasPendingCommands()`.
  Форматы команд (`AudioCommand`):
  - `{ atSample, kind: "ym-write", port: 0|1, address, value }` — прямая
    регистровая запись YM2612 (HLE-драйвер использует её; `ym.write`),
  - `{ atSample, kind: "ym-address", port, value }` / `"ym-data"` — запись
    через адресный/data-порт (как у 68k),
  - `{ atSample, kind: "psg", value }` — байт SN76489,
  - `{ atSample, kind: "dac-sample", dataBase64, rate?, loop?, endSample? }` —
    поток 8-bit unsigned PCM в DAC (по умолчанию 22050 Гц): на каждый сэмпл
    выставляется `0x2B=0x80` (DAC enable) и `0x2A=значение`; при `endSample`
    (абсолютный индекс, не включая его) или конце не-loop данных поток
    останавливается (`0x2A=0x80`, `0x2B=0x00`);
  - `{ atSample, kind: "dac-stop" }` — принудительная остановка потока.
  Некорректные команды (не объект, нецелый/отрицательный `atSample`, порт не
  0/1, значения вне 0..255, неизвестный `kind`, пустой/слишком большой
  `dataBase64`, `rate <= 0`/`> 1e6`, `endSample < atSample`) бросают ошибку
  `audio command #N: ...` до изменения очереди.
- Захват: `capturedFrames`/`capturedSamples`, `getCapturedPcm()` (копия),
  `getCapturedPcmSlice(fromFrame, toFrame)` (клампится), `resetCapture()`,
  `setCaptureAudio(enabled)`, `reset()` (чипы, фильтр, аккумулятор, очередь,
  буфер и DAC). Буфер растёт удвоением без потери данных.
- `summary()` — `{ sampleRate, cyclesPerFrame, cycles, generatedSamples,
  capturedSamples, renderedAudio, pendingCommands, ym, psg }`.

## AudioWorklet

`packages/runtime/src/core/audio-worklet.ts`:

- `createGenesisAudioWorkletSource(processorName = "genesis-audio-processor")`
  собирает самодостаточный ES-модуль ворклета: в него встраивается
  `createGenesisAudioCore.toString()`; глобальные имена ворклета —
  `AudioWorkletProcessor`, `registerProcessor`, `sampleRate`. Процессор
  `GenesisAudioProcessor`:
  - `processorOptions`: `{ sampleRate?, cyclesPerFrame?, captureAudio?,
    captureInitialCapacity?, ymClockHz? }`; железо создаётся с
    `renderAudio: true`, частота синтеза берётся из
    `AudioWorkletGlobalScope.sampleRate` (фактический `AudioContext.sampleRate`),
    а не из `processorOptions.sampleRate` — иначе на 48 кГц-контексте высота и
    привязка `atSample`/`frameStartSample` разошлись бы.
  - `process(inputs, outputs)` рендерит `output[0]` (`renderBlockInto`; для
    моно-выхода правый канал пишется во временный буфер и отбрасывается).
  - Сообщения (`port.onmessage`, ответы `port.postMessage`):
    - `{ type: "schedule", commands, id? }` → `{ type: "scheduled", id, pending }`;
    - `{ type: "reset", config?, id? }` → пересоздать железо с объединённым
      конфигом → `{ type: "reset", id }`;
    - `{ type: "set-capture", captureAudio, id? }` → `{ type: "capture-mode", id, captureAudio }`;
    - `{ type: "clear-capture", id? }` → `{ type: "capture-cleared", id }`;
    - `{ type: "capture", id? }` → `{ type: "capture", id, sampleRate,
      channels: 2, frames, bytes, pcm: ArrayBuffer }` (Int16 PCM
      передаётся transfer-списком);
    - ошибки валидации/неизвестный тип → `{ type: "error", id, message }`
      (процессор не падает).
  - Запись PCM ведётся только при `captureAudio: true` (включается сообщением
    `set-capture` или конфигом); `capture` возвращает копию накопленного.
- `attachGenesisAudioWorklet(options)` — браузерный клиент:
  `{ sampleRate?, cyclesPerFrame?, captureAudio?, captureInitialCapacity?,
  ymClockHz?, processorName?, context?, moduleUrl?, connect?,
  keepContextOpen? }`. Создаёт `AudioContext` (если не передан; `sampleRate`
  используется только при создании собственного контекста) и берёт
  фактическую частоту `context.sampleRate` для `processorOptions.sampleRate`
  и поля `sampleRate` результата. Модуль ворклета грузится либо из Blob URL
  (по умолчанию; требует CSP с `script-src blob:`), либо из статического
  `moduleUrl` (тогда Blob/URL не нужны и достаточно `script-src 'self'`).
  Создаёт `AudioWorkletNode` с `outputChannelCount: [2]` и
  `processorOptions`, подключает к `destination` (можно отключить
  `connect: false`). Возвращает
  `{ mode: "worklet", context, node, processorName, sampleRate, schedule(commands),
  reset(config?), setCaptureAudio(enabled), clearCapture(), capture() →
  Promise<CapturedPcm>, resume(), close() }`. `capture()` координирует
  ответ по `id`; при `close()` ожидающие запросы отклоняются. `close()`
  закрывает собственный `AudioContext` по умолчанию (переданный снаружи
  `context` сохраняется, если явно не указано `keepContextOpen: false`;
  `keepContextOpen: true` не закрывает и собственный). При ошибке загрузки
  модуля/создания узла Blob URL отзывается, а собственный контекст
  закрывается. Если `AudioContext` или `AudioWorklet` недоступны — понятная
  ошибка (fallback на `AudioBuffer` здесь не делается; `AudioEngine` этапа
  7.4 сохраняет свой прежний путь, а с 12.6 сам рендерит через
  `HleZ80SoundDriver` + `GenesisAudioHardware`).
- Синтез идёт **внутри** AudioWorkletProcessor; главный поток только
  планирует команды и запрашивает PCM. С 12.4 звук точной копии в `main.ts` использует
  захваченный HLE-железом PCM через `ScriptProcessorNode` (`remake/native-audio.ts`, без
  ворклета); подключение AudioWorklet-клиента к `main.ts` остаётся необязательной
  оптимизацией (ограничения — `knowledge/native-scenes.md`). CSP `/remake/<game>/`:
  `script-src 'self' 'wasm-unsafe-eval' blob:` — `'wasm-unsafe-eval'` для компиляции
  WASM точной копии, `blob:` для Blob-модуля AudioWorklet в `attachBrowserAudioOutput`.

## HLE Z80-драйвер (`HleZ80SoundDriver`)

Этап 12.2 выбирает **HLE** вариант для Z80 (рекомпиляция Z80-кода не
делается): вместо интерпретации Z80-кода ROM драйвер высокоуровнево играет
извлечённый `SoundBank` и превращает ноты/патчи в регистровые записи YM2612 и
SN76489 (и поток DAC), синхронизированные по кадрам.

- Конструктор `new HleZ80SoundDriver(bank, { sampleRate?, cyclesPerFrame?,
  ymClockHz?, maxSfx? })` (по умолчанию 44100 Гц, 128006 тактов/кадр,
  7 670 453 Гц, 4 SFX; валидация параметров).
- `playMusic(songId, { loop?, restart? })` / `stopMusic()` — одна музыка;
  `loop` по умолчанию `song.loop`. `playSfx(songId, { loop? })` /
  `stopSfx(songId?)` — до `maxSfx` параллельных SFX (самый старый вытесняется;
  `loop` по умолчанию `false`), `stopAll()`, `reset()`. Неизвестный `id` →
  `false`; `state()` — `{ musicSongId, musicLoop, sfxSongIds, nextFrame,
  activeFmVoices, activePsgVoices }`.
- `scheduleFrame(frame)` — вызывать строго последовательно (`frame === nextFrame`,
  иначе ошибка); возвращает `AudioCommand[]` с абсолютными `atSample` (ось
  сэмплов драйвера от 0, совпадает с осью `GenesisAudioHardware`).
  `scheduleFrames(count)` — несколько кадров подряд одним отсортированным
  списком. Кадр «стартует» на `frameStartSample(frame, sampleRate, cyclesPerFrame)`;
  событие ноты попадает в кадр, если `startSample ∈ [start, end)`.
- Ноты `SoundBank` режутся на сегменты: интро `[0, loopStart)` один раз и
  повторы `[loopStart, loopEnd)` с шагом `loopEnd - loopStart` (для `loop=true`
  и валидного loop-региона); иначе один сегмент `[0, durationSeconds]`.
  Конец ноты клампится к концу сегмента. Запуск в середине таймлайна
  невозможен (кроме последовательного планирования); `playSfx` после уже
  запланированных кадров стартует с начала следующего кадра.
- FM: до 5 голосов (каналы YM2612 1..5; канал 6 — DAC), при нехватке
  вытесняется голос с самым ранним key-off (перед этим шлётся key-off).
  Патч разворачивается в записи `0x30..0x8F` с учётом групп операторов
  `S1/S3/S2/S4 → OP1..OP4`, `0xA0/0xA4` (FNUM/BLOCK, `hleYmFrequencyToFnumBlock`),
  `0xB0` (FB/ALG), `0xB4` (панорама/AMS/FMS), глобальный `0x22` (LFO), TL
  несущих с поправкой `gemsCarrierTl` по velocity и key-on/key-off `0x28`
  (маска `0xF0`, код канала `0..2`/`4..6`). После key-off или вытеснения
  канал сразу доступен для следующей ноты (release-хвост на железе при
  переназначении обрывается новой настройкой; отдельной выдержки release в
  HLE нет).
- DAC: нота DAC-патча выбирает сэмпл `((pitch - 12 - 0x30) mod 96)` из
  `patchSet.dacSamples`, шлёт панораму канала 6 (`0xB6=0xC0`) и команду
  `dac-sample` с `rate`/`loop`/`endSample = конец ноты`; на остановку
  владельца — `dac-stop`.
- PSG: 3 тональных канала + шум (control `params[0]&7`); период тона
  `round(3579545 / (32 * freq))` (1..1023), latch/data SN76489 и запись
  громкости. Огибающая — та же 4-стадийная модель, что в `audio-synth`
  (`params[1..5]`), но обновляется **раз на кадр** (60 Гц-тик в конце кадра);
  release начинается по концу ноты, по завершении пишется volume 15.
- Остановка музыки/SFX шлёт key-off/volume 15/`dac-stop` в начало следующего
  кадра (`pendingCommands` попадают в следующий `scheduleFrame`).
- `schedule(commands)` атомарен: сначала валидируется весь пакет, затем
  команды добавляются и устойчиво сортируются по `atSample`; при ошибке
  очередь не меняется (проверено тестом на смешанном пакете).

### Ограничения 12.2

- HLE Z80 не исполняет произвольный Z80-код ROM: поддержаны только
  извлечённые `SoundBank`-песни/SFX GEMS-подобного формата; команды 68k→Z80,
  не выражаемые в `SoundBank` (сложные эффекты, табличные условные переходы
  драйвера, индивидуальные SFX-триггеры по 68k-командам), не моделируются.
  Рекомпилированный Z80-бэкенд не реализован.
- YM2612/SN76489 остаются sample-based приближённой моделью (не кремниевая
  точность): SSG-EG и CH3 special mode/CSM не разворачиваются, LFO/огибающие
  упрощены; PSG pitch-последовательности `psgInstruments` не применяются,
  PSG-огибающая квантуется по кадрам; FM key-on/off и DAC привязаны к
  сэмплам, а PSG-огибающая — к кадру (последний сэмпл кадра).
- `cyclesPerFrame` по умолчанию 128006 (NTSC) для standalone-железа; HLE/эмулятор передают региональный тайминг (PAL 152923);
  точные H/V-прерывания и субстрочная синхронизация — 12.5/12.6.
- PCM-захват хранится в памяти (растёт удвоением); поток в файл/сеть не
  пишется; WAV-кодирование — существующий `encodeWavPcm16` (`audio-synth`).
- `attachGenesisAudioWorklet` требует браузерный `AudioWorklet`; fallback на
  `AudioBufferSourceNode` для нового железа не реализован (старый
  `attachBrowserAudioOutput` в `remake/audio-runtime.ts` продолжает работать).
  Страница `/remake/<game>/` отдаётся с CSP
  `script-src 'self' 'wasm-unsafe-eval' blob:`; `blob:` открывает Blob-модуль
  AudioWorklet, `'wasm-unsafe-eval'` — компиляцию WASM точной копии. Без `blob:`
  модуль ворклета не загружается и `attachBrowserAudioOutput` уходит в fallback
  `AudioBufferSourceNode`; статический `moduleUrl` по-прежнему поддерживается.
- Подключение VDP/звука к сценам `native` и режиму точной копии в `main.ts`
  — этап 12.4; производительность/бюджеты/headless-корпус — 12.5.

## Тесты

- `tests/audio-hardware.test.ts` (26 тестов): реэкспорты и единый набор классов
  (`GenesisSound` работает на том же `GenesisAudioHardware`), валидация
  параметров, счётчик сэмплов без синтеза, захват/срезы/рост буфера,
  `frameStartSample` vs `advanceFrame`/`advanceCycles` при разной нарезке,
  произвольный `cyclesPerFrame`, `setCaptureAudio`/`resetCapture`, точная
  привязка `ym-write`/`psg`/`dac-sample`/`dac-stop` к сэмплу, валидация
  команд; симуляция AudioWorklet (исходник без импортов, рендер блоков,
  `schedule`/`capture`/`clear-capture`/`set-capture`/`reset`/`error`, transfer
  PCM, паритет с прямым железом, паритет на HLE-музыке, частота из
  `AudioWorkletGlobalScope`), `attachGenesisAudioWorklet` с фейковыми
  `AudioContext`/`AudioWorkletNode` (Blob и статический `moduleUrl`,
  фактический `context.sampleRate`, `processorOptions`, команды, `capture`,
  `close`/`keepContextOpen`, ошибки окружения и отказ `addModule`);
  HLE-драйвер: FM-тон ~440 Гц, полифония/вытеснение/velocity, PSG тон+шум и
  огибающая, DAC/панорама/остановка, loop-регион, музыка+SFX/`maxSfx`/stop,
  FNUM/BLOCK, валидация/детерминизм; `skipIf`-прогон локального
  `workspace/extracted/dune/sounds/sound_bank.json`.
- `tests/boundaries.test.ts` (12.2): звуковое железо/тракт/AudioWorklet/HLE в
  Runtime, отсутствие импортов в фабрике (годной для `toString()`),
  Extractor-модули — только реэкспорт/делегирование.
- Прежние `tests/audio.test.ts` (SoundBank/SongSynthesizer/AudioEngine — с 12.6 `AudioEngine` использует HLE-тракт),
  `tests/sound-hardware.test.ts` (Z80/YM/PSG/GenesisSound) и
  `tests/hle-genesis.test.ts` проходят без изменения ожиданий.

## Этап 12.6: приближение YM2612/DAC к GPGX

- Модель остаётся детерминированной sample-based (не побитовый синтез): SSG-EG/CH3 special/LFO
  упрощены; точная эквивалентность PCM с оракулом не заявляется — сравниваются объективные
  метрики (см. `knowledge/m68k-equivalence.md`).
- Ladder effect дискретного YM2612 как в GPGX: для каждого из 6 каналов при `out >= 0`
  добавляется `+4*32`, при `out < 0` — `-(4-muted)*32`; в тишине это DC `+768/32768` (boot-блип
  после HP-фильтра 14 Гц). Микс масштабируется gain `0.217` (калибровка по RMS с оракулом);
  панорама L+R включена при сбросе.
- EG-модель портирована из GPGX (`SL_TABLE`, `EG_RATE_SHIFT/SELECT/INC`, глобальный `egCount`,
  точные key-on/off); при сбросе сохраняется исходное соответствие слотов регистров
  (`chWithin = low & 3`, `opGroup = (low >> 2) & 3`).
- Результат на Dune (420 кадров): PCM-длина 309098 vs 309097 stereo-кадров; boot-блип кадров
  0–4 RMS совпадает в пределах ~1%; общий RMS ratio ≈0.97 (60 кадров — 0.99), корреляция
  покадровой огибающей 0.9999 (60 кадров) / 0.99 (420), музыка стартует на кадре 365,
  best-lag корреляция формы 0.9999 (boot, 60 кадров) / 0.75 (420, музыка).
- Serial-регистр банка Z80 (`0x6000`): 9-битный сдвиговый регистр — каждая запись сдвигает
  бит 0 данных в `bit 8` (`bank = ((bank >> 1) | ((v & 1) << 8)) & 0x1ff`), 9 записей задают банк.
