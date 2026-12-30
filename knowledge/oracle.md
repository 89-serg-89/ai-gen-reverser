# Headless-эталон (оракул) и фиксация версии (Этап 9.1)

Этот документ описывает **dev-инструмент** для сверки нашего эмулятора с проверенным внешним
эмулятором. Оракул **не входит в продукт**: его нет в `RemakePack`, `BasePack`, браузерном
`Runtime`, `Studio`, `Builder` и статических сборках ремейка. Он используется только в
`services/extractor` и локальных тестах.

## Что зафиксировано

| Параметр | Значение |
| --- | --- |
| Движок | Genesis Plus GX (libretro core, сборка в WebAssembly) |
| Внешний dev-пакет | `romdev-core-gpgx@0.15.3` (из проекта `monteslu/romdev`); **не** зависимость продукта, ставится в gitignored `workspace/oracle/` |
| Upstream-репозиторий | https://github.com/libretro/Genesis-Plus-GX |
| Upstream commit (по `versions.json` romdev) | `51348f65738b0c75f4b8b4488fbc67645e3769af` |
| Ядро сообщает | `Genesis Plus GX v1.7.4 162c343`, libretro API `1` |
| Целостность пакета | `sha512-KkiHjJr4IpxtiHaj4GzO+7yBA9/V40MZNK/J2Syh1hOUzaSDE4vhHGTkiD5gCmzdLZtgqinOBzIDSPfTj+4IIA==` |
| `wasm` SHA-256 | `51ca41461f94031d8404a8bdbabeed22e4e06ca3c4d386591e0920df5e938dbc` |
| JS-glue SHA-256 | `b4944858da3fc011f85333e787ed7dcd31d16fc6ea52b1d92985f0df2435bf0a` |
| Лицензия | Genesis Plus GX license (**non-commercial**) |

Всё зафиксировано в `services/extractor/src/oracle/oracle-spec.ts` (`ORACLE_SPEC`). При каждом
запуске `runOracle` проверяются:

- версия установленного npm-пакета (`package.json` пакета);
- SHA-256 `genesis_plus_gx_libretro.wasm` и `genesis_plus_gx_libretro.js`;
- `library_name`, `library_version` и `retro_api_version` загруженного ядра.

Любое расхождение даёт `OraclePinError` (список несовпадений) до запуска ROM. Для обновления
оракула нужно осознанно поменять `ORACLE_SPEC`, тесты и этот документ (включая проверку лицензии).

## Лицензия и границы («в продукт не входит»)

Genesis Plus GX распространяется под некоммерческой лицензией: свободное использование и
модификация для некоммерческих целей, но **перераспространение не может продаваться и не может
использоваться в коммерческом продукте**. Поэтому:

- внешний пакет `romdev-core-gpgx` **не входит** в `package.json`/`package-lock.json`/`Dockerfile`/CI-установку; он ставится только локально в gitignored `workspace/oracle/romdev-core-gpgx` командой `npm run oracle:install` (или подключается через `ORACLE_PACKAGE_PATH`), поэтому не попадает в Docker-образ, CI-кэш зависимостей и продукт;
- код оракула живёт только в `services/extractor/src/oracle/` и импортирует внешний пакет динамически; `Runtime`/`SDK`/`Contracts`/`Studio`/`Builder` не импортируют оракул и не зависят от `romdev-core-gpgx` (это закреплено `tests/boundaries.test.ts`, включая проверку отсутствия пакета в манифестах и `package-lock.json`);
- оракул не попадает в `remake/pack.json`, `base.json`, `build.json`, `runtime.js` и любые публикуемые артефакты;
- `workspace/oracle/`, `workspace/reference/` и `workspace/traces/` перечислены в `.gitignore`; ROM и производные кадры/трассы оракула не коммитятся: тесты работают на синтетической фикстуре, реальный ROM (Dune) проверяется только локально через `skipIf`;
- при необходимости коммерческого продукта следует заменить/исключить этот оракул (или использовать иной эталон с совместимой лицензией), не меняя границы сервисов.

## Установка (dev-only)

```bash
npm run oracle:install
# = npm run build && node scripts/fetch-oracle.mjs
```

`scripts/fetch-oracle.mjs`:

1. скачивает зафиксированный tarball `romdev-core-gpgx@0.15.3` по URL из `ORACLE_SPEC`;
2. проверяет SHA-512 integrity и SHA-1 shasum пакета, затем распаковывает только безопасные tar-записи `package/...` (без path traversal/symlink);
3. проверяет `package.json` (версию), SHA-256 `wasm` и JS-glue;
4. атомарно кладёт пакет в `workspace/oracle/romdev-core-gpgx` (gitignored) и пишет `workspace/oracle/ORACLE-NOTICE.txt` с версией, upstream-коммитом, хешами и лицензией.

Повторный запуск идемпотентен (если версия/хеши совпадают — ничего не качает); `--force` переустанавливает; `WORKSPACE_PATH=/path` задаёт другой workspace. Альтернативно можно распаковать пакет вручную и указать `ORACLE_PACKAGE_PATH=/path/to/romdev-core-gpgx` (или путь к `index.js`) — тогда этот путь используется эксклюзивно.

Порядок поиска оракула: `ORACLE_PACKAGE_PATH` (если задан) → `$WORKSPACE_PATH/oracle/romdev-core-gpgx/index.js` → `./workspace/oracle/romdev-core-gpgx/index.js` → `<repo>/workspace/oracle/romdev-core-gpgx/index.js` → `node_modules/romdev-core-gpgx` (если разработчик поставил пакет вручную). Без установленного оракула `runOracle` бросает `OracleUnavailableError`, а `oracle --status` печатает `Installed: no` и завершается кодом 1; интеграционные тесты `tests/oracle.test.ts` скипаются (`skipIf`), чистые тесты пина/ввода/конвертации идут всегда.

## Устройство

- `services/extractor/src/oracle/oracle-spec.ts` — `ORACLE_SPEC`, `OraclePinError`,
  `OracleError`, `OracleUnavailableError`, проверки `collect*PinMismatches`/`validateOraclePin`.
- `services/extractor/src/oracle/oracle-input.ts` — zod-схема скрипта ввода, имена/биты кнопок
  RetroPad (`b,y,select,start,up,down,left,right,a,x,l,r` → id `0..11`), `parseOracleInputScript`,
  `buildOracleInputMaskTable`.
- `services/extractor/src/oracle/headless-oracle.ts` — загрузка WASM-ядра через libretro C API
  напрямую из Node (Emscripten `Module`, `addFunction` для колбэков, без нативного FFI и без
  браузера): поиск внешнего пакета (`ORACLE_PACKAGE_PATH`/`workspace/oracle`/`node_modules`),
  `runOracle`, `isOracleAvailable`, `getOracleInstallationStatus`,
  `convertOracleFrameToRgba`, типы результата.
- `services/extractor/src/oracle/index.ts` — реэкспорт.

Каждый вызов `runOracle` создаёт свежий экземпляр WASM-ядра и исполняет кадры по одному
(`retro_run`), поэтому результат детерминирован при одинаковом ROM/вводе и не зависит от
реального времени или частоты монитора. Сеть и файлы вне MEMFS не используются.

## API

```ts
import {
  runOracle,
  getOracleInstallationStatus,
  isOracleAvailable,
} from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";

const result = await runOracle({
  rom: fs.readFileSync(romPath),
  frames: 120, // 1..100000
  input: {
    schemaVersion: 1,
    events: [
      { frame: 0, buttons: ["start"] }, // состояние держится до следующего события
      { frame: 4, buttons: [] },
    ],
  },
  capturePngFrames: [0, 119], // 0-based кадры для PNG (base64)
  snapshotFrames: [0, 119], // по умолчанию последний кадр
  includeMemoryData: true, // base64 RAM/VRAM в снимках (иначе только sha256/размер)
  includeAudioWav: true, // base64 WAV (PCM копится только при запросе)
});
```

### Вход (`OracleRunOptions`)

- `rom` — непустой `Uint8Array` (в MEMFS кладётся как `/oracle/rom.gen`);
- `frames` — целое `1..100000` (кадры 0-based);
- `input?` — скрипт ввода (`{ schemaVersion: 1, events: [{ frame, buttons: [...] }] }`);
  события строго по возрастанию уникальных кадров, `frame < frames`, кнопки без дублей;
  состояние кнопок из события действует с этого кадра до следующего события;
- `capturePngFrames?` — список кадров для PNG (PNG кодируется `pngjs`);
- `snapshotFrames?` — список кадров для снимков; по умолчанию `[frames - 1]`;
- `includeMemoryData?` — добавить `ram.base64`/`vram.base64` в снимки (по умолчанию `false`);
- `includeAudioWav?` — добавить `audio.wavBase64` (WAV 44.1 кГц, 16-bit stereo PCM);
- `includeFrameDigests?` — по умолчанию `true`; `false` убирает массив хешей всех кадров.

### Выход (`OracleRunResult`)

- `schemaVersion: 1`, `oracle` — пин `ORACLE_SPEC` + наблюдаемая идентичность ядра/пакета/хешей;
- `rom: { size, sha256 }`;
- `av: { geometry: { baseWidth, baseHeight, maxWidth, maxHeight, aspectRatio }, timing: { fps, sampleRate } }`
  (Genesis Plus GX: `fps ≈ 59.9227434`, `sampleRate = 44100`; геометрия может смениться на
  320×224 после первых кадров);
- `input` — нормализованный скрипт ввода;
- `frames: { requested, digests: [{ frame, width, height, sha256 }] }` — SHA-256 RGBA8-кадра
  (включая фактические `width`/`height` в записи);
- `captures: [{ frame, width, height, sha256, pngBase64 }]`;
- `snapshots: [{ frame, ram: { size, sha256, base64? }, vram: { size, sha256, base64? }, state: { size, sha256 } }]`
  — `RETRO_MEMORY_SYSTEM_RAM` (64 КБ work RAM), `RETRO_MEMORY_VIDEO_RAM` (64 КБ VRAM) и
  `retro_serialize` всего состояния (≈1 МБ), хеши/размеры всегда, байты — по `includeMemoryData`;
- `audio: { sampleRate, channels: 2, frames, bytes, sha256, wavBase64? }` — `sha256` по сырому
  PCM (`int16le` stereo), `bytes = frames * 4`.

## CLI

```bash
npm run oracle:install # один раз: скачать проверенный dev-эталон в workspace/oracle/
node dist/index.js oracle --status
node dist/index.js oracle <rom-path> [frames] [--capture 0,59] [--snapshot 0,59] \
  [--memory] [--wav] [--output extracted/<game>/oracle/trace.json] [--input input.json]
```

- без ROM: `--status` печатает пин, лицензию, версии/хеши установленного пакета и `Pin: ok`
  (или `MISMATCH` с кодом 1);
- ROM и `--input` читаются только из `workspace/` (path-guard + realpath), `--output` — только
  внутрь `workspace/extracted/`; при `--output` пишется полный JSON результата;
- по умолчанию `frames = 60`, печатаются последние 3 хеша кадров, снимки памяти, аудио-хеш и
  (если запрошены) PNG/WAV размеры.

Пример локальной проверки Dune (ROM не коммитится):

```bash
node dist/index.js oracle "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 64 --capture 63 --snapshot 63
```

## Сверка PCM с эталоном (этап 9.4)

`tests/sound-hardware.test.ts` использует `runOracle({ includeAudioWav: true })` для сверки PCM
нашего эмулятора (`runM68kEmulator({ captureAudio: true })`) с Genesis Plus GX:

- PSG probe-ROM (68k пишет `0xC00011`): период 254 → тон ~440 Гц, сравнение числа переходов через
  ноль и нормированной корреляции после выравнивания по задержке;
- Z80 handshake probe-ROM (release reset → request bus → копирование байтов в Z80 RAM → reset →
  memory-mapped PSG через `0x7F11`): проверяет обмен 68k↔Z80 и звук драйвера;
- YM2612 DAC probe-ROM (release reset → request bus → запись `0x2B=0x80`, `0xB6/0xB7 pan`,
  `0x2A=value` через `0xA04000..3`): знак, амплитуда ступени (в пределах 15%) и форма
  экспоненциального спада AC-фильтра (корреляция > 0.95 после выравнивания по пику).

У эталона фиксированная задержка аудиовыхода ~655 сэмплов и high-pass фильтр (~14 Гц), которые
учитываются выравниванием и AC-фильтром `GenesisSound`; такт-в-такт совпадение Z80/M68k-циклов не
требуется. Без установленного оракула эти тесты скипаются (`skipIf`).

## HardwareTrace из оракула (Этап 9.5)

`runOracle({ ..., captureHardwareTrace: true | { ramSnapshotFrames?, includeRamData?, includeVdpDeltaData?, maxVdpDeltaRanges? } })`
прикладывает `hardwareTrace` в формате `knowledge/hardware-trace.md` (`schemaVersion: 1`,
`format: "hardware-trace"`): `source.oracle` с пином пакета/core, VRAM-дельты по кадрам
(`vdpDeltas`, без `registers`/`cram`/`vsram`), покадровые PCM-чанки со SHA-256 (`soundDeltas`),
таймлайн ввода RetroPad (`input.changes`, `encoding: "retropad-buttons"`), снимки RAM
(по умолчанию кадры `0` и `frames-1`, `ramBase64` по `includeRamData`, по умолчанию `true`),
`codeCoverage.available = false` (libretro не отдаёт исполненные PC). CLI: `oracle ... --trace`.
Трасса детерминирована и валидируется той же zod-схемой, что и трасса встроенного эмулятора.

## Дифференциальный стенд и кэш эталонных трасс (Этап 9.6)

`services/extractor/src/oracle/differential-bench.ts` запускает оракул и `runM68kEmulator` на одном
ROM/вводе и возвращает отчёт `differential-bench` v1: первый расходящийся кадр (SHA-256 RGBA),
RAM-diff по снимкам (диапазоны/первое смещение/усечение), звуковой diff (общий PCM, покадровые
PCM-хеши, метрики RMS/peak/mean/max и выравнивание по лучшему лагу ±`maxLagSamples`). Эталонная
трасса кэшируется локально в gitignored `workspace/traces/oracle-cache/<sha256>.json` (формат
`oracle-trace-cache` v1; ключ включает пин `ORACLE_SPEC`, ROM, кадры, нормализованный ввод и
снимки; валидация base64↔size↔SHA-256, атомарная запись, `--no-cache` отключает кэш,
`--cache-dir` только внутри `workspace/traces/`). RAM-снимки оракула на кадре `f` сравниваются с
эмулятором на `atFrame = f + 1`; байты work RAM совпадают по порядку (проверено на Dune). Ввод
RetroPad маппится в структурированный 3-кнопочный геймпад (TH-протокол: `start` и `a` читаются на TH=0; `select/x/y/l/r` не входят в 3-кнопочный пад).
CLI: `diff-bench <rom> [frames] [--input file] [--snapshot a,b] [--region ntsc|pal] [--no-cache]
[--cache-dir path] [--max-steps n] [--output path]`; отчёт только в `workspace/extracted/`.
Детали формата/ограничений и тесты — `knowledge/differential-bench.md`, `tests/differential-bench.test.ts`. Стенд дифференциальной эквивалентности рекомпилированного HLE-ядра против оракула на скриптах/fuzz (`equivalence`, `m68k-equivalence` v1) — `knowledge/m68k-equivalence.md`, `tests/m68k-equivalence.test.ts`.

## Ограничения

- Это **эталон**, а не наш эмулятор: формат `HardwareTrace` реализован в 9.5 (и для оракула, и
  для встроенного эмулятора), дифференциальный стенд — в 9.6 (кэш трасс в `workspace/traces/`,
  отчёт `differential-bench`), корпусный прогон (9.7) — следующий шаг; в 9.1 фиксируются
  контракт запуска/пин/вывод, в 9.4 — точечная сверка PCM на синтетических probe-ROM (PSG,
  Z80 handshake, DAC YM2612).
- Моделируется стандартный Genesis/Mega Drive (ядро поддерживает также SMS/GG, но интерфейс
  9.1 рассчитан на Genesis; для других систем нужны отдельные проверки).
- Поддерживаются пиксельные форматы libretro `0RGB1555`, `XRGB8888`, `RGB565` (Genesis Plus GX
  запрашивает `RGB565`); пиксели конвертируются в RGBA8 детерминированными LUT.
- Ввод — только joypad порта 0 (RetroPad id `0..11`), без мыши/мультитапа и без 6-кнопочных
  расширений; маппинг кнопок RetroPad на кнопки Genesis выполняет ядро.
- Снимки RAM/VRAM отдаются в том порядке байт, в котором их экспортирует libretro-ядро; для
  байтового сравнения с нашим M68k-эмулятором в 9.6 потребуется проверить/учесть порядок
  байт work RAM (Genesis Plus GX может хранить 16-битные слова в порядке хоста).
- Снимок `state` — непрозрачный формат Genesis Plus GX (`retro_serialize`), а не наш формат
  `HardwareTrace`; используется как быстрый отпечаток полного состояния.
- WASM-сборка зависит от версии пакета/сборки компилятора; результат детерминирован для
  зафиксированного пакета и хешей, но не является побитово независимым от всех платформ.
- Реальный ROM-тест (`tests/oracle.test.ts`, Dune) выполняется только если файл ROM есть локально
  (`workspace/roms/...`); в CI идут синтетические фикстуры.

## Этап 12.6: нормализация RAM оракула

`headless-oracle.ts` применяет `normalizeOracleWorkRam` — побайтовый swap внутри каждого
16-битного слова (big-endian 68k → порядок байт нашей HLE-шины) — к RAM-снимкам и RAM-трассам
оракула. Без этого одинаковое содержимое слов давало бы побайтовые отличия в `diffRamBytes`.
Audio WAV (16-bit stereo PCM, 44.1 кГц) используется для объективных метрик
`m68k-equivalence`; `includeAudioWav: true` обязателен при `includeAudio`.
