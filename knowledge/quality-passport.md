# Паспорт качества корпуса ROM (`quality-passport`, Этап 15.2)

`packages/contracts/src/quality-passport.ts`, `services/extractor/src/core/quality-passport.ts`,
`services/extractor/src/core/quality-passport-artifacts.ts` и CLI `quality-passport` дают
детерминированный паспорт качества A/B/C/D для каждого ROM корпуса, кластеризуют ошибки
по принципу «одна причина — много игр», строят автоочередь доработок и перепрогоняют
корпус после улучшения с историей переходов грейдов.

## CLI

```bash
node dist/index.js quality-passport [--rom <path>]... [--no-scan] [--frames n] \
  [--region ntsc|pal] [--oracle] [--output <path>] \
  [--tool-fingerprint <label>] [--improvement <label>] [--force-rerun]
```

- Входы как у `process-all`: рекурсивный скан `workspace/roms/` (`*.gen|bin|md|smd`, без
  symlink-детей, детерминированный порядок), `--rom <path>` добавляет явный ROM внутри
  `workspace/`, `--no-scan` отключает скан. Пустые/слишком большие (>32 МиБ) файлы
  попадают в корпус с `loadError` (`read-error`).
- Явный сценарий ввода для корпусного прогона задаётся в конфиге игры
  `games-configs/<game>.json` секцией `corpus.input` (`{ schemaVersion: 1, events[...] }`
  в формате `OracleInputScript`); он входит в `corpusDigest` (изменение сценария
  инвалидирует кэш) и передаётся в `runCorpus`. События за пределами окна `--frames`
  отбрасываются (короткий прогон не падает; например, `Start` Sonic на 540-м кадре
  работает при `--frames 600`, а на дефолтных 240 просто не входит в окно); сценарий
  валидируется до fingerprint (не более `QUALITY_PASSPORT_MAX_CORPUS_INPUT_EVENTS = 4096`
  событий, ошибка с id записи).
- Корпус прогоняется `runCorpus` (эмулятор: `starts → menu → gameplay → failed`;
  `--frames 1..600`, по умолчанию 240 — реальные игры показывают первый экран после
  ~100–140 кадров, и с 30 кадрами честно получали бы `D/no-display`; `--region ntsc|pal`; `--oracle` включает
  сравнение с установленным dev-оракулом, без оракула — ошибка).
- Для каждого ROM определяется `game` по `game-identity` (конфиг `games-configs` или
  заголовок/имя файла) и читаются артефакты `workspace/extracted/<game>/`:
  `core/{exact-core.json,linked-core.json,program.linked.wasm,program.linked.rom}`,
  `remake/pack.json`, `lifted/lifted-program.json`, `gameplay/generated-rules.json`,
  `analysis/mutability_markup.json`, `analysis/semantic-coverage.json`,
  `analysis/equivalence.json`. Если есть `extracted/queue/report.json`, ошибки
  `failed`-записей очереди прикрепляются к соответствующей игре как дополнительная
  причина (не гейт грейда).
- Выход: `extracted/corpus/passport.json` (или `--output`, только `.json` внутри
  `workspace/extracted/`), пишется атомарно (temp + `rename`). Код 0 при успешном
  отчёте (включая грейды C/D), 1 при ошибках опций/путей/входа/битом старом отчёте.
- `--tool-fingerprint <label>` (≤128, без управляющих символов/ANSI) — метка
  версии/коммита инструмента; `--improvement <label>` (≤128, без управляющих символов/ANSI) —
  подпись применённого улучшения; такие метки с `\n`/`\x1b` отклоняются (код 1);
  `--force-rerun` — перепрогон независимо от fingerprint.

## Грейды A/B/C/D

Правила детерминированные, без LLM и игровых ветвлений:

| Грейд | Условие |
| --- | --- |
| **A** | Корпус доходит до `gameplay`; точное ядро полное и согласованное (exact-core + linked-core + WASM + ROM-образ по путям из `files.wasm.file`/`files.romImage.file`, `coherent`, файлы принадлежат этому ROM); Remake Pack валиден и непустой (сцены + ассеты); `lifted-program`, `generated-rules`, `mutability_markup` и `semantic-coverage` валидны и coverage `complete`; точная копия подтверждена оракулом (`framesMatched == framesCompared`, `ramDifferingBytes == 0`, `audioEqual`) **или** валидным `equivalence` (`fullyEquivalent`; при расхождении эмулятора с оракулом валидный `equivalence` точного ядра снимает `oracle.*-divergence` и подтверждает A). |
| **B** | То же играбельное ядро и Remake Pack (core и remake без причин), но не хватает проверки точной копии (`oracle.unverified` / расхождения) и/или полноты semantic-артефактов (`semantic.coverage-incomplete`, отсутствующие lifted/rules/markup). |
| **C** | Корпус дошёл только до `starts`/`menu` (видимый кадр есть), либо `gameplay` без полного ядра или Remake Pack. |
| **D** | Корпус не запустился (`failed`: `read-error`/`emulator-error`/`fatal-stop`/`step-limit`) или стартовал без видимого кадра (`starts` + `no-display`). |

- `score`: A=100, B=75, C=50, D=0; `summary.averageScore` — среднее по записям (2 знака).
- У записи есть `checks[]` (`corpus.starts/menu/gameplay/display`, `core.present`,
  `remake.present`, `semantic.complete`, `verification.exact-copy` со статусами
  `pass/fail/skip/unknown`), `capabilities{}`, `metrics{}` и `contentHash` (SHA-256
  канонического JSON записи без `contentHash`).
- `semantic.coverage-incomplete` и `oracle.unverified` дают B, а не C: играбельное ядро
  и пак уже есть, расхождение — в полноте пересказа/верификации. Причины `corpus.*`
  вычисляются по `failure` корпуса; для `starts`+`no-display` грейд D.
- Причина `semantic.coverage-missing` (файла отчёта нет) — тоже B при достигнутом
  `gameplay`: на реальном корпусе Sonic с `corpus.input` (`Start` на 540-м кадре,
  `--frames 600`) даёт B, Dune без сценария ввода — C.

## Причины и кластеризация

- Каждая причина: `{id, category, title, detail}`; `category` из
  `corpus | core | remake | semantic | oracle | io | emulator | tool | queue | other`.
- Известные причины имеют стабильные id: `corpus.fatal-stop.<reason>`, `corpus.step-limit`,
  `corpus.no-display`, `corpus.no-menu`, `corpus.no-gameplay`, `core.missing`,
  `core.exact-core-missing`, `core.linked-core-missing`, `core.incoherent`,
  `core.wasm-missing`, `core.rom-image-missing`, `core.invalid`, `remake.missing`,
  `remake.invalid`, `remake.incomplete`, `semantic.lifted-missing|invalid`,
  `semantic.rules-missing|invalid`, `semantic.markup-missing|invalid`,
  `semantic.coverage-missing|invalid|incomplete`, `oracle.unverified`,
  `oracle.frame-divergence`, `oracle.ram-divergence`, `oracle.audio-divergence`,
  `oracle.equivalence-invalid|incomplete`, `io.empty-rom`, `io.rom-too-large`,
  `io.not-found`, `io.permission-denied`, `io.invalid-json`, `tool.r2-missing`,
  `queue.game-collision`.
- Произвольные ошибки (например, `pipelineError` из `process-all`/`extract-all`)
  нормализуются: пути (`C:\...` и `C:/...` в т.ч. с пробелами/`Program Files (x86)`,
  `file:///...`, UNC `\\server\share\...`, `/...` включая одиночный `/tmp` и пути с
  пробелами, включая прозаические слова в сегменте вроде `My for review\...`) → `<path>`
  (общий `redactQualityPaths`: жадное сопоставление до явных разделителей может
  проглотить хвост фразы — это осознанно безопаснее утечки части пути), hex → `0x?`, длинные hex → `<hash>`,
  числа → `#`, нижний регистр; id = `<category>.<slug>.<sha8(normalized)>`. Значит,
  одинаковые ошибки разных игр с разными путями/адресами попадают в один кластер.
- `clusters[]` сортирован по `id`: `{id, category, title, detail, entryCount, entries[], grades{A,B,C,D}}`.
  Кластер ровно один на каждый `cause.id`, встречающийся в записях; `entries` и
  `grades` пересчитываются планировщиком и проверяются валидатором.
- `pipelineError` не влияет на грейд (не гейт): если артефакты и корпус в порядке, запись
  остаётся A/B, но причина остаётся в кластере и очереди.

## Автоочередь доработок

`queue[]`: по одному элементу на каждый открытый кластер, `rank` с 1. Для каждой причины
для каждой затронутой записи паспорт пересчитывается с «игнорированием» этой причины
(движок временно снимает её ограничение); если грейд растёт — запись попадает в
`expectedChanges[] {entryId, game, from, to}`, а `improvingEntries` = число таких записей.
`potentialBestGrade` — лучший достижимый грейд среди затронутых записей при устранении
именно этой причины. Сортировка: `improvingEntries` desc → число затронутых записей desc
→ `potentialBestGrade` (A лучше) → `causeId`. У каждого элемента есть `action`
(детерминированная подсказка по категории/причине, без LLM).

## Перепрогон корпуса и история

- `fingerprint` = SHA-256 канонического JSON от
  `{format:"quality-passport-fingerprint", schemaVersion, rulesVersion, sourceVersion,
  frames, region, compareOracle, maxSteps (или null), corpusDigest, toolFingerprint}`
  (по умолчанию `toolFingerprint:"builtin"`; в CLI `maxSteps` не задаётся).
- `corpusDigest` = SHA-256 канонического JSON отсортированного списка
  `{id, game, romSha256, loadErrorSha256}` (для loadError без ROM — `romSha256 = "0"*64`).
  Поэтому добавление/удаление/замена ROM или смена `game`/`loadError` меняет fingerprint
  и автоматически запускает перепрогон без `--improvement`/`--tool-fingerprint`/`--force-rerun`.
- Решение о перепрогоне (`decideQualityPassportRerun`): нет прошлого отчёта → `initial`;
  `--force-rerun` → `force-rerun`; fingerprint изменился → `fingerprint-changed`;
  передан новый `--improvement` (отличный от последнего в истории) → `improvement`;
  иначе отчёт берётся из кэша (`cached`, без перезаписи файла и без вызова эмулятора).
  После изменения инструмента/правил достаточно изменить `--tool-fingerprint`
  (или `QUALITY_PASSPORT_SOURCE_VERSION`/`RULES_VERSION` при выпуске), и следующий
  запуск автоматически перепрогонит корпус.
- `rerun.history[]` (до 100 последних запусков) хранит `run` (последовательный номер),
  `fingerprint`, `toolVersion`, `improvement`, `reason`, `summary{total, byGrade, openCauses}`,
  `entries[{id, game, grade, score, contentHash}]` (отсортированы по `id`) и `openCauses[]`
  (отсортированы).
- `rerun.changes` для не-первого запуска: `fromRun`, `fromFingerprint`,
  `gradeImproved[]`, `gradeRegressed[]`, `addedEntries[]`, `removedEntries[]`,
  `resolvedCauses[]` (были в прошлом `openCauses`, исчезли), `newCauses[]`,
  `stillOpenCauses[]`, `byGradeDelta{A,B,C,D}`. Всё пересчитывается валидатором из
  `history[-2]`/`history[-1]`, а не принимается на веру.

## Контракт `quality-passport` v1

`packages/contracts/src/quality-passport.ts` (браузерно-безопасно: zod + `content-hash`):

- Публичные функции валидации/сериализации: `validateQualityPassportReport`,
  `parseQualityPassportReportJson`, `stringifyQualityPassportReport` (сама zod-схема
  отчёта внутренняя):
  `schemaVersion: 1`, `format:"quality-passport"`, `source{engine,version}`,
  `config{frames,region,compareOracle,rulesVersion,toolFingerprint}`,
  `summary{total,byGrade,averageScore,entriesWithCauses,openCauses,queueItems}`,
  `clusters[]`, `queue[]`, `entries[]`, `warnings[]`, `rerun{fingerprint,toolVersion,
  improvement,reason,history[],changes|null}`. Все объекты `.strict()`.
- Инварианты валидатора: `contentHash` каждой записи и `score` по грейду
  (`QUALITY_PASSPORT_SCORE_BY_GRADE`: A=100/B=75/C=50/D=0); сводка/счётчики грейдов; набор
  кластеров ровно по `cause.id` записей (сортировка по `id`), `entryCount`/`entries`/`grades`/
  `category`/`title`/`detail` согласованы с первой (по `id` записи) причиной; для очереди
  валидируются покрытие кластеров ровно один раз, `rank` последовательный,
  `affectedEntries`/`affectedGrades`/`category`/`title` из кластера,
  `improvingEntries === expectedChanges.length`, сортировка/уникальность `expectedChanges`,
  `from` равен текущему грейду, `to` лучше, `potentialBestGrade` равен лучшему грейду среди
  затронутых записей (для improving — `to`, иначе текущий), а порядок `queue[]` —
  `improvingEntries desc → affectedEntries.length desc → potentialBestGrade → causeId`;
  текст `queue.action` проверяется только на непустоту/длину (семантику действия задаёт
  движок); история — `run` последовательные, записи отсортированы по `id`, последний
  снимок совпадает с текущими записями/сводкой/`openCauses`; `changes` пересчитывается из
  последних двух снимков.
- Анти-DoS предпроверка до zod (P1-1 безопасности): `validateQualityPassportReport`
  сначала проверяет сложность JSON (глубина ≤64, узлы ≤2 000 000, массивы ≤10 000,
  а для `entries`/`history[].entries`/`clusters[].entries`/`queue[].affectedEntries`/
  `expectedChanges` — ≤5 000, записи ≤5 000, история ≤100, `capabilities`/`metrics` —
  ≤256 ключей, суммарные ссылки `clusters[].entries`/`queue[].affectedEntries` ≤200 000)
  и дешёво проверяет типы элементов горячих массивов (объекты/строки), и только потом
  вызывает zod; `formatZodIssues` отдаёт не более 25 issues (каждый issue обрезан до
  ~500 символов: путь ≤200, сообщение ≤300) + строку «and N more validation issue(s)
  omitted», поэтому 32-МиБ JSON с сотнями тысяч невалидных элементов отклоняется быстро
  и с ограниченным сообщением. Обновление
  `zod` 3→4 (GHSA-mrhx-c7xc-m3w5) остаётся отдельным долгом (TD-59), но новые пути
  15.2 не пропускают в zod гигантские массивы/деревья.
- `createEmptyQualityPassportArtifacts()` и `computeQualityPassportEntryHash(entryWithoutHash)`
  — общие помощники движка и тестов.

## Сбор артефактов и безопасность

`collectQualityPassportArtifacts({workspaceRoot, game, romSha256?})`:

- проверяет slug `game` (`^[a-z0-9][a-z0-9-]{0,127}$`), `extracted` и `extracted/<game>`
  не symlink и их `realpath` внутри `workspace`/`extracted`; файл не symlink, `realpath`
  внутри `extracted/<game>`, размер JSON ≤ `QUALITY_PASSPORT_MAX_ARTIFACT_BYTES` (64 МиБ —
  реальные `lifted-program.json` Dune/Sonic весят 20–40 МиБ и должны валидироваться, а не
  считаться «слишком большими»),
  не пустой; только обычные файлы; чтение идёт с `O_NOFOLLOW` (POSIX) через проверенный
  `realpath` и повторной проверкой размера/типа открытого дескриптора (на Windows
  `O_NOFOLLOW` не применяется — остаётся проверка `lstat`/`realpath`); дополнительно
  `lstat` каждого компонента пути (промежуточные каталоги не symlink), после открытия —
  повторная сверка `dev/ino`/`realpath` (закрывает гонку подмены файла/каталога; hardlink
  файла внутри `extracted/<game>/` на внешний файл остаётся общим ограничением);
  до zod-парсеров контрактов JSON артефакта проходит дешёвую предпроверку сложности
  (глубина ≤48, узлы ≤500 000, массивы ≤25 000, ошибка «artifact JSON …» вместо
  неограниченного накопления issues zod 3);
- валидирует существующими парсерами (`parseExactCoreArtifactJson`,
  `parseLinkedCoreManifestJson`, `parseRemakePackJson`, `parseLiftedProgramJson`,
  `parseGeneratedRulesJson`, `parseMutabilityMarkupReportJson`,
  `parseSemanticCoverageJson`, `parseEquivalenceReportJson`);
- сверяет `rom.sha256` с текущим ROM у `linked-core`, `semantic-coverage` и `equivalence`
  (артефакты другой версии ROM не доверяются: `core.invalid`/`semantic.coverage-invalid`/
  `oracle.equivalence-invalid`);
- тексты ошибок санитизируются (абсолютные пути → `<path>`/`workspace`), сырые исключения
  наружу не пробрасываются, кроме невалидного slug.

## Тесты

`tests/quality-passport.test.ts`: грейды A/B/C/D на синтетическом корпусе, причины и
checks, кластеризация «одна причина — две игры», сортировка/потенциал очереди, ошибки
очереди как не-гейт причины, нормализация путей/чисел/hex, негативные проверки
валидатора (contentHash/сводка/кластеры/очередь/история), перепрогон по
fingerprint/improvement/force + `changes`/история, сбор артефактов (пустой каталог,
невалидный JSON, symlink наружу), CLI `quality-passport` (первый прогон, кэш,
перепрогон после улучшения с `D→C` и разрешением причины, валидация опций), дефолт
`DEFAULT_QUALITY_PASSPORT_FRAMES = 240` и лимит артефакта 64 МиБ (17 МиБ JSON принимается
без размерной ошибки, разреженный файл 64 МиБ + 1 байт отклоняется по размеру).

## Ограничения

- «Играбельность до конца» в корпусе не измеряется отдельным сценарием: B означает
  играбельное ядро (gameplay по классификатору корпуса, полное точное ядро и Remake
  Pack) с известными пробелами проверки/пересказа, а не пройденную до финала игру.
- `semantic-coverage.json`/`equivalence.json`/`exact-core` в `extracted/<game>/`
  должны быть получены локально (`extract-all`/`equivalence`); без них паспорт честно
  ставит B/C/D и кладёт причину в очередь.
- `--oracle` требует установленного dev-оракула; без него A возможен только при
  наличии валидного `analysis/equivalence.json` (`fullyEquivalent`).
- Fingerprint по умолчанию не хэширует код инструмента: после улучшения нужно сменить
  `--tool-fingerprint` (или версию контракта/правил); иначе отчёт считается кэшем.
- События `corpus.input` за пределами `--frames` не применяются (короткий прогон
  валиден); для сценариев позже дефолтных 240 кадров запускайте `--frames 600`.
- `remake/base/**` и веб-сборка (`remake/web/`) в паспорте не проверяются (это зона
  `build-remake`/браузерных гейтов 15.0a/15.0b); проверяется `remake/pack.json` и ассеты
  через его валидатор.
- История хранит до 100 запусков; более старые отбрасываются, `run` продолжает расти.
  Прошлый отчёт читается с лимитом 32 МиБ; для очень больших корпусов (тысячи ROM × 100
  снимков истории) файл может превысить лимит — тогда команда завершается с подсказкой
  убрать/перенести старый отчёт и пересобрать историю; CLI также читает все ROM через
  `discoverProcessQueueInputs` (TD-109) и хранит их байты в памяти до запуска.
- Артефакты с гигантскими массивами/деревьями (свыше лимитов предпроверки: 25 000 элементов
  в массиве, 500 000 узлов, глубина 48) или больше 64 МиБ считаются невалидными
  (`artifact JSON …`), даже если zod-схема теоретически допускает больше; это осознанный
  анти-DoS предел (лимит размера поднят с 16 до 64 МиБ в 20.1 под реальные lifted-program,
  при этом чтение/разбор всё равно ограничены сверху).
- `zod` 3.25.76 имеет известный advisory GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404); новые пути
  чтения отчёта/артефактов защищены предпроверкой и лимитами issues, но обновление zod до
  ≥4.6.6 — отдельная задача (TD-59).
- Один ROM-вход = одна запись; дедупликация одинаковых ROM, как в `process-all`, здесь
  не выполняется (одинаковые байты под разными именами могут получить разные `game`).
