# Security-аудит шага 17.3 — открытые функции потока/ввода/камеры/HUD и скриптовые сценарии

## Вердикт

Блокирующих уязвимостей (P0/P1) не обнаружено. Новые модули соблюдают границы
(контракт `open-logic` — только zod, Runtime — без Node/M68k, сверка с оракулом —
dev-only внутри `services/extractor/src/oracle/`), недоверенный ввод сценариев
валидируется `.strict()`-схемами с лимитами, прототипных ключей/поллюшена нет,
path/FS/shell/DOM-поверхности в диффе отсутствуют, утечек путей/секретов/ROM-байтов
нет. Найдены только P2 (robustness/hardening, не эксплуатируются как обход
границ): неограниченная длина строк `mismatches` в отчёте (подтверждено
репро-вызовом: валидный сценарий с длинным ожидаемым HUD бросает
`OpenLogicValidationError` вместо отчёта `passed: false`), доверие к типу `GameModel`
в dev-верификаторе/`Object.hasOwn` для `model.maps[...]`, изменяемая ссылка
`OpenLogicSession.entities` и отсутствие явного лимита размеров PNG при декодировании
кадра оракула. Гейты взяты из таблицы `reviewer` (повторно не запускались).

## Область проверки

- Шаг 17.3 ROADMAP, диапазон `cfaeb22..рабочее дерево` (изменения не закоммичены).
- Ключевые файлы (прочитаны целиком): `packages/contracts/src/open-logic.ts`,
  `packages/runtime/src/remake/open-logic.ts`,
  `services/extractor/src/oracle/open-logic-verify.ts`, `tests/open-logic.test.ts`;
  изменения в `packages/contracts/src/{types,index,contract-versions}.ts`,
  `workspace/games-configs/dune.json`, `docs/architecture.md`, `docs/tech-debt.md`,
  `docs/history.md`, `docs/README.md`, `ROADMAP.md`, `knowledge/{open-logic,README,game-model}.md`.
- Окружение: `services/extractor/src/oracle/{vdp-golden,headless-oracle}.ts`,
  `services/extractor/package.json`, `packages/contracts/src/game-model.ts` (лимиты
  схемы/`boundedRecord`), `AGENTS.md`, `docs/architecture.md`.
- Гейты: по таблице `reviewer` (передана в промпте) — `npm test` 1295 passed/18 skipped,
  `typecheck`/`build`/`check:boundaries` 14/14, `docs:check` pass. Точечно:
  репро-проверка P2-1 на собранном `dist` (валидный сценарий с ожиданием
  `hud.lines` из 64×256 символов → `OpenLogicValidationError: checkpoints.0.mismatches.0:
  String must contain at most 512 character(s)`); проверка поведения `z.record` с
  ключом `__proto__` (zod 3.25.76 отклоняет ключ по `identifierSchema`). Зависимости
  не менялись (`package.json`/lock в диффе нет) — `npm audit` не требовался.

## Находки

### P0/P1

Нет.

### P2-1 — неограниченные строки `mismatches` в отчёте (robustness/wail)
`packages/runtime/src/remake/open-logic.ts:835-839` (`compareValue`), `:887`
(`mismatches.slice(0, 64)`), контракт `packages/contracts/src/open-logic.ts:294`
(`mismatches` — строки `max(512)`), `:985` (`validateOpenLogicReport` в
`runOpenLogicScenario`).
Вектор: валидный по схеме сценарий `expected.hud.{resources,objectives,lines}`
(массивы до 128/64/64 элементов со строками до 256 символов) сравнивается целиком
через `JSON.stringify(expected) !== JSON.stringify(actual)`; при расхождении строка
`mismatch` получается ~10–45 КБ и не усекается. `runOpenLogicScenario` затем валидирует
собственный отчёт и бросает `OpenLogicValidationError` вместо возврата
`passed: false` с диагностикой; в `verifyOpenLogicScenario`
(`services/extractor/src/oracle/open-logic-verify.ts:73`) `baseReport` вычисляется до
запуска эмулятора, поэтому исключение прерывает всю сверку. Не обход границ и не
утечка (конфиг сценария локальный/dev), но отчётность и негативные кейсы ломаются
на допустимом входе. Почему важно: сам валидный отчёт `open-logic` v1 должен
приниматься схемой (согласованность `passed`), сейчас внутренняя генерация может
создавать документ, не проходящий собственную схему.
Фикс: усекать каждую строку `mismatch` до 512 (например,
`value.slice(0, 512)` с маркером `…` в `compareValue` или при push), либо сравнивать
HUD-массивы поэлементно с короткими путями; добавить тест на длинный `expected.hud.lines`
(и на согласованность `validateOpenLogicReport(runOpenLogicScenario(...))` для всех
полей ожидания).

### P2-2 — доверие к `GameModel` и непроверяемые lookup'ы `model.maps[...]` (hardening)
`packages/runtime/src/remake/open-logic.ts:562` (`model.maps[mission.mapId]`),
`:652-653` (`refreshDerived`), `:622` (`activeMap`), `services/extractor/src/oracle/open-logic-verify.ts:70-73`
(`options.model` передаётся в `runOpenLogicScenario` без `parseGameModel`/`validateGameModel`).
`options.model` типизирован `GameModel`, но при прямом вызове API (dev-верификатор,
будущие потребители 17.4–17.5) можно передать сырой JSON: `mission.mapId = "__proto__"`
(или отсутствующий ключ) даёт `model.maps["__proto__"] === Object.prototype`, затем
`resolveOpenCamera`/`buildOpenHud` получает `undefined`-поля/`NaN`; валидированная
модель (`validateGameModel` проверяет ссылку `mapId`) безопасна, поэтому это
hardening, а не достижимая уязвимость продукта. Остальные обращения в модуле уже
используют `Object.hasOwn` (`listOpenMissionGroups:190`, `buildMissionEntities:371,376-377,508`,
`constructor:567`, `currentMission:627`, `evaluateOpenStateExpectation:868`).
Фикс: в `verifyOpenLogicScenario` валидировать/парсить модель (`parseGameModel` или
`validateGameModel`) до запуска, в `OpenLogicSession` — читать карту через
`Object.hasOwn(model.maps, mission.mapId) ? model.maps[mission.mapId] : undefined`
(как уже сделано для `model.missions`/`model.units`).

### P2-3 — изменяемая ссылка на сущности сессии (integrity)
`packages/runtime/src/remake/open-logic.ts:609-611` (`get entities(): readonly OpenLogicEntity[]`
возвращает `this.currentEntities` без копии; `state`/`snapshot()` при этом клонируют
состояние). Внешний код (хуки/адаптер/тесты) может мутировать массив/объекты и влиять
на следующий `step`/`buildOpenHud` (источник — доверенный код проекта, не внешний
ввод, к продукту пока не подключено — `knowledge/open-logic.md`). Фикс на будущее:
возвращать `this.currentEntities.map((entity) => ({ ...entity }))` или `readonly`
глубокий клон, как в `snapshot()`.

### P2-4 — декодирование PNG оракула без явного лимита размеров (dev-only hardening)
`services/extractor/src/oracle/open-logic-verify.ts:60-63` (`PNG.sync.read` в
`decodePngRgba`), `:135-139`. Кадр приходит из `runOracle` (локальный пинованный
libretro-core, dev-only, PNG не является внешним вводом), но `pngjs` выделяет буфер по
заголовку без ограничения размеров; дополнительно нет проверки `width/height` до
`compareVdpFrames` (там проверяются только положительность и длина RGBA). Риск
теоретический (подмена/баг оракула/зависимости), практического вектора в продукте нет.
Фикс: ограничить `width`/`height` разумным максимумом (например, ≤ 1024 или
геометрией core) после декодирования/до сравнения; достаточно пометки/hardening.

## Проверенный чек-лист

- **Пути и ФС:** не применимо — новые модули не работают с ФС/путями; тест читает
  фиксированные `workspace/...` пути, dev-сценарий Dune под `RUN_DUNE_OPEN_LOGIC=1`.
  `verifyOpenLogicScenario` принимает `rom: Uint8Array`/`model`, пути не парсит.
- **Инъекции команд:** не применимо — `child_process`/`exec`/`execFile` в диффе нет;
  оракул вызывается через существующий `runOracle` (без изменений).
- **Веб/Studio/XSS/CSP:** не применимо — новых HTTP-маршрутов/HTML/DOM нет;
  `OpenLogicSession` к `main.ts`/рендеру не подключён. HUD-строки очищаются от
  управляющих символов (`truncate`, `open-logic.ts:181-185`) и ограничены по длине
  (160/256/512); HTML-экранирования нет, но HUD нигде не вставляется в разметку
  (при будущем HTML-рендере потребуется экранирование — отметить в 17.5/17.6).
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm`/динамических импортов
  в диффе нет; `openLogic`-сценарии — декларативные JSON-данные, не код. Границы:
  `contracts/open-logic.ts` — только `zod`; `runtime/remake/open-logic.ts` —
  `contracts` + `./input.js` (без Node/M68k); `oracle/open-logic-verify.ts` — в
  dev-only `oracle/`, `pngjs` уже в зависимостях Extractor (новых пакетов нет).
  `tests/boundaries.test.ts` по таблице reviewer — 14/14.
- **Валидация и DoS:** схемы `.strict()`, лимиты `frames ≤ 60 000`, `events ≤ 512`,
  `checkpoints 1..64`, `scenarios ≤ 16`, `viewport 8..1024`, координаты ≤ 1 000 000,
  ресурсы ≤ 128, идентификаторы `^[A-Za-z0-9][A-Za-z0-9._-]*$` (первые символы —
  буква/цифра, `__proto__` отклоняется; проверено на zod 3.25.76), строки/массивы
  ограничены. `events` — строго возрастающие уникальные кадры, дубли кнопок и
  checkpoint id/frame отклоняются (`superRefine`). `z.record` валидирует ключи, запись
  идёт в собственные свойства (`resources`/`hud`, `models.*`), прототип-поллюшена нет;
  сравнение ожиданий использует `Object.hasOwn` для `resources` и `switch` в
  `buttonsMask` (тест на `constructor`/`toString`). Ограничение по DoS: сверка
  запускает эмулятор с `maxSteps: 1e9` и оракул до 60 000 кадров без отдельного
  бюджета времени — уже зафиксировано в `TD-141` (dev-only, локальный конфиг),
  дублировать запись не требуется.
- **LLM-границы:** не применимо — LLM в шаге не участвует; отчёт строится
  детерминированно.
- **Сеть/Docker/зависимости:** новых зависимостей/лок-файлов нет; сетевых вызовов в
  новых модулях нет; `Dockerfile`/`docker-compose` не менялись; дефолты привязки
  хостов не затрагиваются.
- **Утечки и юридический периметр:** в диффе нет ROM-файлов, байтов ассетов,
  `workspace/extracted/`, golden-байтов, секретов/ключей, абсолютных пользовательских
  путей. `dune.json` содержит только относительный сценарий (кадры/кнопки/ожидания).
  `verifyOpenLogicScenario` в отчёт пишет `game`/`scenarioId`/состояние/warnings
  (`stopReason`, `pc` эмулятора) — путей/стека нет; `OpenLogicValidationError`
  содержит пути zod-полей, не файловые пути.
- **Границы сервисов/оракул:** `open-logic-verify.ts` лежит в
  `services/extractor/src/oracle/`, импортирует `runOracle`/`compareVdpFrames` только
  оттуда, не экспортируется в продукт/браузерную сборку, не импортируется из
  Studio/Builder/Runtime; `openLogic` в `GameRemakeConfig` — dev-конфигурация, в
  `RemakePack`/web-сборку не переносится (по `knowledge/open-logic.md`).

## Пробелы тестов безопасности

- Нет теста на усечение/валидируемость `mismatches` при длинных `expected.hud.*`
  (P2-1) — сейчас такой кейс бросает исключение.
- Нет негативного теста на `verifyOpenLogicScenario` с невалидной/сырой `GameModel`
  и отсутствующим `mapId`/`__proto__` (P2-2), а также на отсутствующий кадр
  (`frameCheck.error`) / раннюю остановку эмулятора (`warnings`) / `checkFrame: false`
  без оракула (последнее отмечено в `TD-141`).
- Нет теста на `decodePngRgba`/нечитаемый PNG от оракула (P2-4, dev-only).
- Нет теста на неизменяемость `session.entities` после внешней мутации (P2-3).
- Нет теста на попытку добавить невалидные ключи ресурсов через
  `initialState.resources`/`expected.resources` (`__proto__`) — покрыто схемой и
  проверено вручную, в `tests/open-logic.test.ts` отсутствует.
