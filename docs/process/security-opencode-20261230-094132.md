# Security-аудит шага 17.2 ROADMAP

## Вердикт

Блокирующих уязвимостей (P0/P1) не найдено: шаг 17.2 — локальный Node-экстрактор
(`extractGameModel`) без исполнения внешних команд, без рендера HTML/DOM и без записи
за пределы `workspace/extracted/` при штатном вызове из `extract-all` (входной ROM
проверяется `resolveExistingInsideWorkspace`, выход — `resolveExtractedOutputPath`,
конфиг и отчёт проходят zod-схемы с `.strict()` и лимитами). Найдены четыре P2
(hardening/дефекты на недоверенном ROM/конфиге), блокирующими не являются.

## Область проверки

- **Шаг:** 17.2 ROADMAP — извлечение реальных таблиц Dune через `data-map` и трассы,
  evidence/confidence, сценарии ввода.
- **Диапазон ревизий:** `e97fad7..рабочее дерево` (включая неотслеживаемые
  `knowledge/game-model-extraction.md`, `packages/contracts/src/game-model-extraction.ts`,
  `services/extractor/src/core/game-model-extract.ts`, `tests/game-model-extraction.test.ts`).
- **Ключевые файлы:**
  - `services/extractor/src/core/game-model-extract.ts` (новый, 1497 строк);
  - `packages/contracts/src/game-model-extraction.ts` (новый, zod-схемы конфига/отчёта);
  - `packages/contracts/src/contract-versions.ts`, `types.ts`, `index.ts` (дескрипторы/типы);
  - `src/index.ts` (ветка `extract-all`: путь ROM, путь вывода, вызов экстрактора);
  - `workspace/games-configs/dune.json` (секция `remake.gameModel`), docs/knowledge.
- **Гейты:** таблица `reviewer` в промпте не передана (отмечено); полный набор не
  перезапускался. Точечно: `npm test -- tests/game-model-extraction.test.ts` — 7/7 passed
  (включая локальный Dune-кейс). Зависимости/лок-файл не менялись — `npm audit` не нужен.
  Границы пакетов не менялись (новый extractor-модуль импортирует только `contracts`,
  `runtime/remake/input`, `runtime/core/genesis-region`, локальные `data-map`/`m68k-emulator`;
  `check:boundaries` не запускался).
- **Сопутствующее окружение:** `packages/contracts/src/node/path-guard.ts`,
  `services/extractor/src/core/data-map.ts` (интерфейс опций), `services/builder/src/remake-export.ts`
  (чтение `game_model.json` с лимитом размера и `validateGameModel`), `docs/architecture.md`
  («Инварианты и безопасность»), `knowledge/game-model-extraction.md`.

## Находки

### P2-1. Поиск по ключам из ROM через прототипную цепочку (CWE-1321 класс, без pollute)
- **Где:** `services/extractor/src/core/game-model-extract.ts:239` (`config.files.fileEnds?.[entry.name]`),
  `:565` (`config.files.fileEnds?.[item.name]`), `:823` (`entitiesConfig.overrides[row.key]`).
- **Суть:** ключи приходят из недоверенного ROM (`name` файла из каталога и `key`
  строки INI). Обращение `obj[key]` без `Object.hasOwn` находит унаследованные свойства
  `Object.prototype`. Для файла ROM с именем `__proto__`/`constructor`/`toString`
  `fileEnds[name]` возвращает не `undefined`, а объект/функцию; `parseHexAddress`
  получает не строку (`constructor` → `Number.parseInt(fn, 16)` = 15, `__proto__` → `NaN`),
  что приводит к исключению «outside 24-bit» или ошибочному `end`. Для строки INI с
  ключом `__proto__`/`constructor` `overrides[key]` трактуется как существующий override:
  в evidence добавляется фиктивная запись `kind: "config"` (искажение доказательной базы).
  Глобальной поллюшен нет (только чтение, `Object.hasOwn` уже используется в других местах).
- **Вектор:** специально сформированный ROM (имя файла/ключ строки INI `__proto__`,
  `constructor`) при штатном конфиге 17.2; эффект — отказ извлечения (DoS на своём же
  ROM) или ложное evidence.
- **Фикс:** проверять `Object.hasOwn(fileEnds, name)`/`Object.hasOwn(overrides, rowKey)`
  перед доступом (или строить `Map`/`Object.create(null)` из записей конфига).

### P2-2. Публичный API `extractGameModel` пишет в `outputDir` без path-guard
- **Где:** `services/extractor/src/core/game-model-extract.ts:1491-1495`
  (`fs.mkdirSync(options.outputDir)`, `writeFileSync` для `game_model.json`/`extraction.json`).
- **Суть:** границы `workspace/extracted/`, symlink/junction-защита и запрет записи по
  произвольному пути обеспечиваются только вызывающим CLI (`src/index.ts`,
  `resolveExtractedOutputPath`). Прямой вызов API из другого кода/скрипта с произвольным
  `outputDir` запишет JSON куда угодно (паттерн уже зафиксирован как TD-124/TD-126/TD-132/TD-134;
  для 17.2 — новый экземпляр).
- **Вектор:** только при программном вызове `extractGameModel` с недоверенным `outputDir`
  или подменённом symlink; из CLI не достижимо.
- **Фикс:** валидировать `outputDir` (`resolveExtractedOutputPath`/`resolveRealPath` внутри
  или явно требовать проверенный префикс) либо завести запись в `docs/tech-debt.md`
  аналогично TD-134.

### P2-3. Бюджет CPU/памяти сценариев ограничен только по-элементно (aggregate DoS конфига)
- **Где:** `packages/contracts/src/game-model-extraction.ts:56-64,340` (`scenarios` ≤ 16,
  `frames` ≤ 60 000, `maxSteps` ≤ 500 000 000, `maxMemoryRecords` ≤ 2 000 000),
  `services/extractor/src/core/game-model-extract.ts:284-320` (цикл по всем сценариям без
  общего лимита шагов/времени/памяти; `defaultMaxSteps` до 50 000 000 на сценарий).
- **Суть:** легитимный, но неаккуратный или намеренно завышенный `remake.gameModel`
  в JSON конфигурации игры даёт до 16 × 500 млн шагов эмулятора и до 16 последовательных
  трасс по 2 млн записей (`memoryTrace`) — время работы CLI и пик памяти не ограничены
  сверху разумным бюджетом (плюс `dataMap.fuzz` до 32 итераций × 5 млн шагов).
- **Вектор:** конфиг игры (`workspace/games-configs/<game>.json`) — вход, который
  пользователь/агент может править; злонамеренный/ошибочный конфиг вешает `extract-all`.
  Из браузера/сети не достижим.
- **Фикс:** ввести общий бюджет экстракции (суммарные `maxSteps`/`maxRecords` или
  таймаут) и снизить потолок `scenario.maxSteps` (напр. ≤ 50 млн), либо явно
  документировать как доверенный конфиг.

### P2-4. Управляющие/терминальные символы из INI-ключей попадают в warnings и console (CWE-117 класс)
- **Где:** `services/extractor/src/core/game-model-extract.ts:651,667,670,714,744`
  (`parseIniSection` декодирует строку как latin1 без фильтра печатных ASCII; `row.key`
  идёт в `warnings.push(...)`), `:1370`/`:1487` (warnings в отчёте/модели),
  `src/index.ts:6297` (`console.log("Warning: " + warning)`).
- **Суть:** в отличие от имён файлов (проверяются на `0x20..0x7e`) и текстов миссий
  (скан только печатных ASCII), ключи/значения INI могут содержать ESC/CR/управляющие
  байты. Предупреждения о дублях/невалидных числах печатаются в консоль как есть →
  ANSI/terminal injection при разборе специально сформированного ROM; в JSON-отчёте и
  `game_model.json.warnings` строки сохраняются с сырыми управляющими символами
  (Studio/DOM их не рендерит через HTML — проверено, `innerHTML` в Studio отсутствует;
  риск ограничен консолью/логами).
- **Вектор:** недоверенный ROM с ESC-последовательностью в ключе INI; запуск
  `extract-all`/`extract-game-model` в терминале.
- **Фикс:** санитизировать `row.key` (и строки warnings) — резать/экранировать
  управляющие символы или требовать печатный ASCII (как для имён файлов).

## Проверенный чек-лист

- **Пути и ФС:** `extract-all` берёт ROM через `resolveExistingInsideWorkspace`
  (`src/index.ts:6287`), выход — `resolveExtractedOutputPath(path.join("extracted", game, "game-model"))`
  (`:6288-6290`); `game` дополнительно валидируется схемой `options.game` (`game-model-extract.ts:1353`).
  Внутри модуля — только `outputDir` + фиксированные имена файлов (P2-2). Traversal/`..`/backslash
  через имена ROM-файлов не используется для путей ФС (имена только ключи Map/JSON).
  Symlink-обход на `outputDir` закрыт path-guard CLI (см. path-guard.ts:58-74, resolveRealPath).
  Гонок TOCTOU сверх общего для проекта паттерна не добавлено.
- **Инъекции команд:** внешних процессов/vm/exec в шаге нет — не применимо.
- **Веб/Studio:** UI/HTTP-слои шагом не менялись; новые данные (`game_model.json`,
  `extraction.json`) проходят форматы и потребляются Builder/Runtime/Studio через
  существующий валидированный путь (17.1), `innerHTML` не используется; XSS/CSP не затронуты.
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm` отсутствуют; эмулятор
  `runM68kEmulator` ограничен `maxFrames`/`maxSteps`/`maxMemoryRecords` (по-элементно, P2-3).
- **Валидация и DoS:** конфиг и отчёт — zod `.strict()` с лимитами (`identifier` regex
  исключает `__proto__`/`__leading-underscore`, ID-поля, `maps` 1..8, `tables` ≤ 32,
  `rows` ≤ 2048, `entities` ≤ 768, `texts` ≤ 1024, `warnings` ≤ 256 с truncate, evidence ≤ 64);
  скан текста `0x20..0x7e`, длина ≤ 4096; циклы по ROM ограничены длиной ROM;
  регэкспы без вложенных квантификаторов (ReDoS нет); proto-lookup — P2-1.
- **LLM-границы:** LLM в шаге не участвует — не применимо.
- **Сеть/Docker/зависимости:** новых зависимостей/Docker/сетевых вызовов нет; секретов в
  диффе нет (проверено поиском по новым файлам).
- **Утечки и юридический периметр:** в диффе только адреса/метаданные/синтетика;
  реальные ROM-байты и `workspace/extracted/` не коммитятся; отчёт/модель не содержат
  локальных путей и имени ROM (тест `serialized not.toContain("workspace")` / имени ROM;
  подтверждено чтением кода: `outputDir`/`romPath` в output не попадают).

## Пробелы тестов безопасности

- Нет негативного теста на ключи ROM-файла/строки INI `__proto__`/`constructor`/
  `toString` (P2-1).
- Нет теста на управляющие/ESC-символы в INI-ключе → warning/JSON (P2-4).
- Нет теста верхних границ конфига (`scenarios` 16 × maxSteps, `maxMemoryRecords`,
  `resources`/`columns` с большим числом ключей) и на то, что отчёт/модель не содержат
  абсолютных путей при `outputDir` вне workspace (P2-2/P2-3).
- Нет теста на не-ASCII байты в INI-ключе/значении (сейчас проходит в latin1, кроме
  имён файлов) и на `maxEntries` с нулевым терминатором (ветка warning `not terminated`
  без реального прогона каталога, заполненного до лимита).
