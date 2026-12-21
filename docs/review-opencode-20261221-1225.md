# Аудит последних правок (Sonic 1 + Этап 6.1) — ai-gen-reverser

**Дата:** 2026-12-21 12:25
**Область:** коммиты после прошлого аудита (`a475137`): `224ca84` («правки по аудиту»), `8599f65` (ROADMAP, Этап 7), `f00c2ef` («этап 6.1»), `a8c308c` («sonic»); основной фокус — последний коммит `a8c308c` и проверка закрытия пунктов прошлого аудита.
**Прогон проверок:** `npm test` — 37 файлов passed, 1 skipped; 364 теста passed, 7 skipped (r2/Dune-сьюты без ROM/r2; в выводе только предупреждение git о CRLF в игнорируемом `workspace/extracted/slow.txt`); `npm run typecheck` — чисто; `npm run build` — чисто.

---

## Вердикт

Последние правки — практичный шаг к Sonic 1: добавлены `decodeKosinskiWithInfo` с `consumedBytes`, детекция Kosinski-сжатого Z80-образа (SMPS DAC-драйвер), `tileBase` для tilemap-слоёв и конфиг `sonic.json` без хардкода в коде; пункты прошлого аудита (golden-векторы сжатия, граф вызовов, флаги эмулятора, `response_format` без tools) действительно закрыты кодом и тестами, test/typecheck/build зелёные. При этом новые пути для Sonic пока нельзя считать надёжными: явный `size` у Kosinski-сжатого драйвера фактически игнорируется (декодер читает за пределами указанного окна, а `size < 0x20` отвергается), метаданные `compression/decompressedSize` теряются в результате детекции, `driver.json`, CLI и отчёте, а `tileBase` в рендере пропускает индексы ниже базы без преобразования и рисует `tile 0` для пустых/внеплоскостных ячеек. Все три новых пути не покрыты юнит-тестами (кроме одного синтетического 8-байтового Z80-фикстура), а документация и промпты не обновлены. P0 нет; до эксплуатации Sonic-конфига стоит закрыть P1-1…P1-3.

---

## Сильные стороны (≤5)

1. **Kosinski-детекция встроена в существующий конвейер без дублирования декодера**: `decodeKosinskiWithInfo` переиспользует проверенный golden-векторами декодер, `consumedBytes` корректно учитывает eager-reload дескриптора (проверил на потоке из `tests/gfx-compression.test.ts:232-242` — `consumedBytes == stream.length`), а `inspectDriverImage` подключается и к `findCopyReferencedDrivers`, и к `analyzeCandidate` (`src/core/sound.ts:263-287, 303-305, 405-407`).
2. **`tileBase` протянут сквозь все слои типизации**: `PlaneConfig` (`src/types/index.ts:98-99`), zod-схема `titleScreenConfigSchema` (`src/agents/asset-hunter-agent.ts:91`), JSON Schema `TITLE_SCREEN_STRUCTURED_OUTPUT` (`src/core/structured-output.ts:124`), валидация в `TileDecoderTool` (`src/tools/tile-decoder-tool.ts:164-167, 211, 259`) и `RenderPlane`/`renderViewport` (`src/core/gfx.ts:35-36, 736-739`).
3. **Конфиг Sonic 1 оформлен по философии проекта**: адреса/форматы вынесены в `workspace/games-configs/sonic.json`, `notes` честно фиксирует ограничения (только foreground, SMPS MIDI не поддерживается), код остаётся универсальным, path-guard/запись только в `extracted` не затронуты.
4. **Пункты прошлого аудита закрыты по коду, а не только по ROADMAP**: независимые golden-векторы Sonic 1 для Kosinski/Nemesis/Enigma со сверкой SHA-256 и ссылками на эталонные декодеры (`tests/helpers/compression-golden.ts`, `tests/gfx-compression.test.ts:28-43`), `BaseAgent` больше не смешивает `responseFormat` с непустым `tools` и проверен моком провайдера, который падает на такой комбинации (`src/core/agent.ts:73-81`, `tests/agent.test.ts:169-217`), в графе вызовов исключены внутрифункциональные `jmp`, дубликаты адресов и перекрытия (`src/core/call-graph.ts`), в эмуляторе исправлены `V` при ASL, флаги при count=0, тихая инициализация памяти и выравнивание.
5. **Детерминированность и предсказуемость сохранены**: новые проверки не вводят LLM в детерминированные ветки, ошибки повреждённых потоков по-прежнему пробрасываются/логируются, а тесты не требуют реального ROM.

---

## Проблемы

### P0

Не выявлено.

### P1

#### P1-1. Явный `size` больше не ограничивает Kosinski-декодирование Z80-образа; валидация `size` противоречит сжатым потокам
- **Файлы:** `src/core/sound.ts:270-287` (`inspectDriverImage`), `src/core/sound.ts:489-511` (`detectSoundDriver`, `size`/`resolvedSize`), `src/core/sound.ts:398-438` (`analyzeCandidate`), `src/types/index.ts:125-130` (`SoundDriverImageConfig.size`), `tests/sound-driver-detector.test.ts:147-168`.
- **Суть:**
  - При провале проверки сырой сигнатуры `inspectDriverImage` вызывает `decodeKosinskiWithInfo(rom, address, { maxOutputBytes: MAX_DRIVER_SIZE })`, вообще не передавая `size` и не ограничивая `consumedBytes`. Декодер читает ROM за пределами окна `[address, address + size)`.
  - `detectSoundDriver` валидирует `size` как `0x20..0x2000`, затем `analyzeCandidate` подменяет `size` на `inspected.romBytes` (длина сжатого потока). Проверено на синтетическом ROM: Kosinski-поток длиной 35 байт, `{ address: 0x3000, size: 0x20 }` → `detection.size = 35` (прочитано 3 байта за пределами указанного размера), `{ address: 0x3000, size: 0x30 }` → тоже `35` (заявленный размер молча проигнорирован). Обратная сторона: 13-байтовый поток из нового теста нельзя передать явным `size` — сработает `size must be an integer in 0x20..0x2000`, хотя сжатый образ валиден.
  - Комментарий к `SoundDriverImageConfig.size` по-прежнему говорит «Размер образа в байтах (<= 0x2000, размер Z80 RAM)», что для сжатого драйвера неверно: в ROM хранится сжатый поток, а не образ.
- **Почему важно:** `sounds.z80Driver.size` — единственная граница, которой пользователь/конфиг может ограничить регион драйвера. Сейчас для сжатых образов она не работает ни как верхняя граница декодирования, ни как нижняя (min 0x20), а результат может быть больше запрошенного размера. Это ломает контракт `SoundDriverDetectorTool` («size — размер Z80-образа драйвера в байтах») и может привести к чтению соседних данных ROM при ошибочном адресе.
- **Предложение фикса:**
  - добавить в опции `decodeKosinskiWithInfo` лимит входа (`maxInputBytes`/`maxConsumedBytes`) и в `inspectDriverImage` передавать `size` как границу; при `consumedBytes > size` считать попытку сжатия неуспешной;
  - развести семантику полей: `romSize`/`compressedSize` (байты в ROM) и `imageSize`/`decompressedSize` (байты Z80-образа); проверять `0x20..0x2000` по распакованному образу, а не по сжатому потоку;
  - не запускать эвристическое Kosinski-декодирование, если явно передан `size` и режим сжатия не задан конфигом (см. P2-2), либо добавить `compression?: "kosinski"` в `SoundDriverImageConfig`;
  - обновить описание параметра `size` в `SoundDriverDetectorTool` и тесты: явный `size` меньше/больше потока, поток короче 0x20, граница `consumedBytes <= size`.

#### P1-2. Метаданные сжатия теряются в результате детекции, `driver.json`, CLI и `report.md`; смысл `size` изменился молча
- **Файлы:** `src/core/sound.ts:44-62` (`SoundDriverCandidateReport`), `src/core/sound.ts:64-79` (`SoundDriverDetection`), `src/core/sound.ts:398-438` (`analyzeCandidate`), `src/tools/sound-driver-detector-tool.ts:96-125, 135-152`, `src/index.ts:238-268` (CLI `extract-sounds`), `src/agents/full-reverse-agent.ts:212-239` (звуковая секция `full-reverse`).
- **Суть:**
  - `compression` и `decompressedSize` добавлены только в `SoundDriverCandidateReport`; в верхнеуровневом `SoundDriverDetection` их нет, в `document.image` и `data` инструмента — тоже нет (`size: detection.size` и всё), в `driver.json` они видны лишь случайно внутри `candidates[]`.
  - Для сжатого драйвера `detection.size` / `image.size` — это длина **сжатого потока в ROM**, при этом `entryOffset` и `stackPointer` посчитаны по **распакованному** образу. `source.size` равен `null` (конфиг Sonic без `size`), а признак сжатия есть только в англоязычной строке `evidence`.
  - CLI печатает `Driver image: 0x072E7C (N bytes, entry ..., SP ...)` без упоминания сжатия; `full-reverse` кладёт в манифест/отчёт только `size` из результата инструмента.
- **Почему важно:** `driver.json` — машиночитаемый артефакт Этапа 4.1; по нему и по `report.md` агенты/пользователь интерпретируют драйвер. Сейчас `size` для Dune (несжатый образ) и для Sonic (сжатый поток) означает разные вещи без структурного признака; любой потребитель, который прочитает `image.size` байт по `romAddress`, получит сжатый поток вместо Z80-образа, а отчёт не покажет, что образ сжат.
- **Предложение фикса:**
  - поднять `compression?: "kosinski"`, `romSize`, `imageSize`/`decompressedSize` в `SoundDriverDetection`, в `document.image` и в `data` инструмента, в `FullReverseSoundDriver` и в `renderFullReportMarkdown`;
  - определить и задокументировать: `image.size` — размер Z80-образа после распаковки, `image.romSize`/`source.romSize` — сколько байт занимает поток в ROM (для несжатых совпадает); либо явное переименование `size` → `romBytes` + `imageBytes`;
  - выводить сжатие в CLI (`extract-sounds`: `compressed kosinski, N bytes in ROM -> M bytes image`) и в `notes`/`evidence`;
  - тест на `SoundDriverDetectorTool` с Kosinski-драйвером, проверяющий поля JSON и `data`.

#### P1-3. `tileBase`: индексы ниже базы не преобразуются, пустые/внеплоскостные ячейки рисуют `tile 0`; Sonic-конфиг не защищён от этого
- **Файлы:** `src/core/gfx.ts:727-749` (`renderViewport`), `src/core/gfx.ts:29-39` (`RenderPlane.tileBase`), `src/tools/tile-decoder-tool.ts:164-167, 205-213`, `workspace/games-configs/sonic.json:19-33`, `src/agents/asset-hunter-agent.ts:186, 190`.
- **Суть:**
  - Логика `let tileIndex = word & 0x7ff; if (plane.tileBase !== undefined && tileIndex >= plane.tileBase) tileIndex -= plane.tileBase;` (`src/core/gfx.ts:736-739`) оставляет индексы `0 < tileIndex < tileBase` как есть. Если в реальном tilemap встретится индекс, например, `5` при `tileBase = 512`, рендер попытается взять `tile 5` из буфера тайлов (в прогоне-пробе — `Invalid tile index 5 ... available 2 tiles`) или нарисует чужой тайл, если он существует.
  - Для `word = 0` (вне плоскости — `gfx.ts:732-735`; пустые ячейки внутри плоскости) `tileIndex` остаётся `0`, и рендер вызывает `decodeTileIndices(tiles, 0)` — пустые и внешние по отношению к плоскости 34×22 ячейки рисуются как `tile 0` (палитровая линия 0). В `sonic.json` плоскость `34×22` смещена на `(3,3)` в viewport `40×28` и не задаёт `transparentColor0: true`, т.е. вся рамка 3 тайла по периметру (и все пустые ячейки) будет залита `tile 0`. Корректность результата зависит от того, пустой ли тайл 0 в Nemesis-наборе, что нигде не проверяется.
  - Для нового параметра нет ни одного юнит-теста: `tests/` не содержит `tileBase`; `tests/universal-formats.test.ts` использует плоскость без смещения и без базы (viewport меньше плоскости), `tests/tile-decoder.test.ts` — тоже без `tileBase`.
- **Почему важно:** Именно на этом параметре держится извлечение Sonic 1; при малейшем отличии реального Enigma-tilemap (ненулевой индекс ниже 0x200) извлечение либо упадёт с неинформативной ошибкой, либо молча добавит мусор в PNG; рамка/пустые ячейки с `tile 0` — вероятный визуальный дефект. Отсутствие тестов делает регрессию невидимой в CI.
- **Предложение фикса:**
  - задать явную семантику: при `tileBase` индекс `0` и внеплоскостные ячейки — «пусто/прозрачно» (не рисовать), ненулевой индекс `< tileBase` — либо пропускать как пустой, либо бросать понятную ошибку конфига (`tile index N < tileBase B at (tx,ty)`), но не алиасить на `tile N`;
  - для плоскости-фона/единственной плоскости учесть прозрачность: не заполнять пиксели вне плоскости/для `word === 0` (в т.ч. без `transparentColor0`);
  - добавить юнит-тесты `renderViewport` и `TileDecoderTool`: `tileBase > 0`, `word = 0` внутри и вне плоскости, корректный индекс `>= tileBase`, индекс `< tileBase`, границы `tileBase` 0/2047 и ошибки валидации;
  - в `sonic.json` явно указать `transparentColor0` при необходимости и проверить PNG на реальном ROM (или golden-фикстуре с offset-полями).

### P2

#### P2-1. Ослабленная сигнатура Z80-входа расширяет поверхность ложных срабатываний; документация противоречит коду
- **Файлы:** `src/core/sound.ts:98-133` (`analyzeZ80Entry`), `src/core/sound.ts:343-383` (`classifyStructural`), `src/tools/sound-driver-detector-tool.ts:22`, `README.md:90`, `AGENTS.md:114-117`, `knowledge/sound-drivers.md:76-106`.
- **Суть:** `entrySignature` теперь требует только `DI` (один или несколько `0xF3`) + `LD SP,nn` в диапазоне `0x401..0x2000`; `IM 1` и `JP` стали необязательными (`sound.ts:125-130`), а SMPS-ветка классификатора больше не проверяет `im1` (`sound.ts:378-383`). В сочетании с эвристическим Kosinski-декодированием (P2-2) любой мусор, распаковавшийся в байты `F3 ... 31 lo hi` с SP в диапазоне, может быть принят за драйвер; при явном адресе без сигнатуры это ещё и даёт `SMPS`/`custom` вместо `unknown`. При этом README, AGENTS, `knowledge/sound-drivers.md` и описание инструмента по-прежнему описывают сигнатуру как `DI; IM 1; LD SP; JP`.
- **Почему важно:** Детектор — эвристика, и ослабление без документирования/негативных тестов повышает риск ложного «SMPS» на произвольных данных; расхождение доков и кода подрывает доверие к `driver.json`.
- **Предложение фикса:** применять ослабленную проверку только к распакованным Kosinski-образам (или требовать хотя бы `im1`/`jumpTarget`/обращения к портам YM2612/PSG/ASCII-тег для сырых образов); для SMPS-ветки вернуть `entry.im1` или явно описать исключение; добавить негативные тесты (`F3 31 xx xx` без IM1/JP и без портов; `SP` на границах `0x400`/`0x2001`); синхронизировать docs/README/AGENTS/описание инструмента.

#### P2-2. Kosinski-проба выполняется неявно для любого кандидата без сигнатуры, без лимита входа и без конфиг-переключателя
- **Файлы:** `src/core/sound.ts:269-287` (`inspectDriverImage`), `src/core/sound.ts:289-314` (`findCopyReferencedDrivers`), `src/core/gfx.ts:340-343` (guard декодера `(rom.length - srcOffset) * 8 + 16`).
- **Суть:** При каждом попадании `0xA00000` в ROM (`findCopyReferencedDrivers` перебирает до 129 позиций вокруг каждого hit) и для каждого кандидата-операнда с подходящим target, не прошедшего сырую сигнатуру, запускается Kosinski-декодирование с `maxOutputBytes = 0x2000`, но без ограничения входных байт и без возможности отключить эвристику. Повреждённый/случайный поток с повторяющимся `ext == 1` может прогонять байты до конца ROM, а ошибки декодера молча проглатываются. Конфиг не содержит поля `compression`, поэтому для сжатого драйвера Dune-подобный явный сценарий невозможен — всегда используется пробный декод.
- **Почему важно:** На больших ROM с множеством ссылок на `0xA00000` это лишняя работа и потенциальные ложные «Kosinski»-кандидаты; поведение неявное и недокументированное.
- **Предложение фикса:** ограничить попытку Kosinski входным окном (например, `min(size ?? remaining, MAX_DRIVER_SIZE + запас)`), кэшировать результат по адресу на время вызова `detectSoundDriver`, добавить явный флаг/поле конфига `compression?: "kosinski"` (и при нём не пробовать сырой путь/или пробовать его первым), логировать причину неуспеха в `evidence` при отладке.

#### P2-3. `sizeInferred` помечает точную длину сжатого потока как «выведенную эвристически»; авто-поиск сжатых драйверов ограничен 68k-ссылкой
- **Файлы:** `src/core/sound.ts:303-305`, `src/core/sound.ts:418-420`, `src/core/sound.ts:543-548`.
- **Суть:** `findCopyReferencedDrivers` для Kosinski возвращает точный `consumedBytes` как `size`; затем в авто-поиске `sizeInferred = seed.size !== undefined || inferred !== undefined` всегда `true`, и в `evidence` попадает `driver size inferred heuristically as N bytes` (при том, что N — точная длина потока из декодера). Кроме того, сжатый драйвер в авто-поиске находится только если в пределах ±64 байт от ссылки на `0xA00000` есть `LEA/MOVEA` на сжатый источник; Sonic без явного `sounds.z80Driver.address` может не найтись. Это ограничение не отражено в `knowledge/sound-drivers.md`.
- **Почему важно:** Ложная строка «inferred heuristically» путает агента/пользователя и расходится с реальным происхождением размера; ограничение авто-поиска — часть контракта детектора.
- **Предложение фикса:** ввести источник размера (`sizeSource: "explicit" | "decoder" | "copy-routine" | "heuristic" | "none"`) и не добавлять предупреждение о heuristic для `decoder`; задокументировать ограничение авто-поиска сжатых драйверов и, при желании, искать Kosinski-кандидатов по ссылкам на декомпрессор/вызовы `DACDriverLoad` или по сигнатурам.

#### P2-4. Документация и промпты не обновлены под новые возможности
- **Файлы:** `src/agents/asset-hunter-agent.ts:183-190` (JSON-пример в системном промпте без `tileBase`), `knowledge/compression-algorithms.md:110-140` (пример конфига и ограничения без `tileBase`), `knowledge/sound-drivers.md:1-106` (нет Kosinski-сжатых Z80-образов, `size` описан как размер образа, сигнатура `DI; IM1; LD SP; JP`), `AGENTS.md:85-117`, `README.md:69, 90`, `ROADMAP.md` (нет записи о Sonic-конфиге и `tileBase`).
- **Суть:** В коде появились `tileBase`, `compression: "kosinski"`, `decompressedSize`, ослабленная сигнатура входа и `sonic.json`, но ни в `knowledge/`, ни в `ASSET_HUNTER_SYSTEM_PROMPT`, ни в `AGENTS.md`/`README.md` это не отражено; LLM-discovery не знает про `tileBase` (схема поле допускает, а пример и текст — нет). `README.md:365-374` по-прежнему предлагает `"romFile": "sonic.gen"`, тогда как `sonic.json` использует `"sonic/Sonic The Hedgehog (USA, Europe).gen"`.
- **Почему важно:** Проект строит документацию как исполняемый контракт для агентов (RAG по `knowledge/`); неописанные поля/форматы снижают качество LLM-fallback и вводят в заблуждение по `size`.
- **Предложение фикса:** обновить `knowledge/compression-algorithms.md` (пример с `tileBase`, ограничения рендера), `knowledge/sound-drivers.md` (Kosinski-сжатый Z80, семантика `size`/`compression`), `ASSET_HUNTER_SYSTEM_PROMPT` (добавить `tileBase` в JSON-пример и пояснение), `AGENTS.md`/`README.md`/ROADMAP; добавить тест, валидирующий `titleScreen` всех `workspace/games-configs/*.json` через `validateSceneConfig`.

#### P2-5. JSDoc `decodeKosinski` переехал на интерфейс; `consumedBytes` не покрыт прямыми тестами
- **Файлы:** `src/core/gfx.ts:258-291` (`KosinskiDecodeResult` вставлен между JSDoc и `decodeKosinski`), `src/core/gfx.ts:357` (`consumedBytes`), `tests/gfx-compression.test.ts:193-320`.
- **Суть:** Подробное описание формата Kosinski теперь документирует `interface KosinskiDecodeResult`, а функция `decodeKosinski` осталась без комментария. `consumedBytes` проверяется только косвенно (новый тест Z80-детектора и мой ручной прогон на boundary-потоке), нет теста на непустое смещение `srcOffset` и на реальный golden-вектор (сколько байт потока съедено до терминатора).
- **Почему важно:** Мелкий дефект документации API и пробел в контракте нового поля, от которого теперь зависит размер драйвера.
- **Предложение фикса:** перенести JSDoc к `decodeKosinskiWithInfo` (и короткий — к `decodeKosinski`), добавить тесты `decodeKosinskiWithInfo`: `consumedBytes === stream.length` для eager-reload boundary-кейсов, `srcOffset > 0`, сравнение с длиной golden-потока (или ожидаемым потреблением), что возврат `decodeKosinski` эквивалентен `.data`.

#### P2-6. `BaseAgent`: финальный schema-вызов теряет исходный ответ и дублирует парсинг, отличный от `extractJsonObject`
- **Файлы:** `src/core/agent.ts:12-27` (`isJsonObjectContent`), `src/core/agent.ts:95-121`, `src/core/llm-json.ts:1-14`, `tests/agent.test.ts:169-217`.
- **Суть:** `isJsonObjectContent` принимает только строку целиком или ровно один ```json fence; агенты же извлекают JSON через `extractJsonObject`, который допускает текст вокруг блока/объекта. Ответ вида «Вот конфиг: {...}» вызовет лишний финальный запрос со схемой (дополнительные токены/латентность, лишняя зависимость от поддержки `response_format`), хотя агент его всё равно разберёт. При этом `content = finalResponse.content` (`agent.ts:103`) затирает предыдущий ответ: если финальный вызов вернул пустой контент или бросил исключение (провайдер не поддержал `response_format` без tools), агент вернёт пустоту/упадёт вместо исходного текста.
- **Почему важно:** Это регрессия надёжности LLM-веток (все три агента discovery): лишний вызов на каждый валидный, но «разговорный» ответ и потеря ответа при сбое финального вызова.
- **Предложение фикса:** определять «уже есть JSON-объект» через ту же логику, что `extractJsonObject` (попытаться извлечь/распарсить, не требовать отсутствия текста вокруг); обернуть финальный вызов в `try/catch` с fallback на исходный `response.content` при ошибке/пустом ответе; покрыть тестами: текст вокруг JSON, ```json с текстом вокруг, пустой ответ финального вызова, исключение провайдера на финальном вызове.

---

## Пробелы тестов

1. **`tileBase` и Sonic title screen:** нет ни одного теста на `renderViewport` с `tileBase` (индекс `>= base`, `< base`, `0`/внеплоскостные ячейки, комбинация с `transparentColor0`, flips/palette line), нет теста `TileDecoderTool` на валидацию `tileBase` (0, 2047, -1, 2048, дробное) и на ошибку «индекс ниже базы»; нет теста `validateSceneConfig`/structured output с `tileBase`; `universal-formats.test.ts` не проверяет offset/border-сценарий, как в `sonic.json`; нет golden PNG/палитры Sonic title screen (сейчас конфиг фактически не верифицируется в CI).
2. **Kosinski-сжатый Z80-драйвер:** покрыт только синтетическим 8-байтовым образом из 4×`DI` + `LD SP`; нет реального golden-потока Sonic 1 DAC-драйвера (несмотря на то что `s1disasm` уже используется для golden-векторов сжатия), нет теста явного пути `{ address, size }` с Kosinski (в т.ч. `size < consumedBytes`/`size < 0x20`, граница 0x20/0x2000), нет проверки полей `compression`/`decompressedSize` в `detectSoundDriver`/`SoundDriverDetectorTool`/`driver.json`/`full-reverse`, нет негативного теста на случайные данные, которые Kosinski-декодируются в `DI; LD SP` без реального драйвера, нет теста авто-поиска, когда ссылка на сжатый источник находится дальше ±64 байт от ссылки на `0xA00000` или отсутствует (конфиг-only сценарий Sonic).
3. **`decodeKosinskiWithInfo`:** нет прямых тестов `consumedBytes` (включая eager-reload границу, `ext`-терминатор на 16-м бите, `srcOffset > 0`, golden-вектор), нет теста, что `decodeKosinski` сохраняет поведение при ошибках/лимитах после выделения wrapper'а.
4. **`analyzeZ80Entry`/классификатор:** нет негативных тестов на ослабленную сигнатуру (много `F3`, `DI` + валидный SP без `IM 1`/`JP` и без портов, SP на границах `0x400`/`0x2000`, `JP >= 0x2000`), на GEMS без `IM 1`, на SMPS с SP `0x1Fxx` и «чужим» `JP`; нет теста, что `findZ80EntrySignatures` по-прежнему требует `F3 ED 56`.
5. **Размер/эвристики детектора:** нет проверки, что `sizeInferred` не выставляется для точной длины из декодера; нет теста на `size` исходного конфига в `source`/`image`; нет нагрузочного/регрессионного теста на ROM с множеством `0xA00000` и ложных Kosinski-попыток (время/число попыток).
6. **Документация/конфиги:** нет теста, валидирующего все файлы `workspace/games-configs/*.json` (как минимум `graphics.titleScreen` через `validateSceneConfig` и `sounds.z80Driver` поля), из-за чего опечатки в `tileBase`/`format`/`address` не ловятся до запуска на реальном ROM.
7. **`BaseAgent` structured output:** нет тестов на «текст + JSON» без fence (лишний вызов), ```json внутри текста, пустой/бросивший исключение финальный schema-вызов (сохранение исходного ответа), а также на провайдер, который поддерживает tools, но не поддерживает `response_format` только на финальном вызове.
