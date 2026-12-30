# Security review — шаг 18.1 (кампания open-logic, прогресс, save/load)

- **Вердикт:** блокирующих уязвимостей (P0/P1) нет. Новых файловых операций, сетевых запросов, `eval`/`new Function`, DOM-инъекций, зависимостей и утечек секретов/ROM/абсолютных путей шаг не вносит; недоверенный save state валидируется zod-схемами с лимитами, prototype pollution не проходит (`__proto__` отсекается `identifierSchema`, `constructor`/`prototype` как ключи безопасны — доступ через `Object.hasOwn`/`Object.defineProperty`). Найдены два P2 (частичное изменение прогресса при отклонённой загрузке; неограниченные числовые поля/граница счётчиков в save state), не блокирующие шаг; их следует внести в `docs/tech-debt.md` либо закрыть малой правкой.

## Область проверки

- **Шаг:** ROADMAP 18.1 «Все миссии кампании, прогресс, сохранения/загрузка (`remake-save-state`), поражение/победа/финал».
- **Диапазон:** рабочее дерево относительно HEAD `22d0be7` (не закоммичено).
- **Файлы (прочитаны целиком):** `packages/contracts/src/{open-logic,remake-save-state,contract-versions}.ts`, `packages/runtime/src/remake/{open-logic,campaign,main}.ts`, `services/extractor/src/core/contract-migrations.ts`, `tests/campaign.test.ts`, `tests/helpers/headless-remake.ts`; диффы документации (`README.md`, `docs/architecture.md`, `docs/tech-debt.md`, `knowledge/{open-logic,input-regions-saves,browser-remake}.md`).
- **Гейты:** полный набор не перезапускался; по таблице reviewer в задании — typecheck/build/`check:boundaries` (14/14)/`docs:check`/полный `npm test` (1356 passed / 20 skipped), после P2-правок точечно campaign/contract-migrations/boundaries (37 passed) и typecheck. `npm audit --omit=dev` не запускался: `package.json`/lock-файл не менялись.
- **Точечные негативные проверки (node по `dist`):**
  - ключи прогресса `__proto__` → отклонён `identifierSchema`; `constructor`/`prototype` принимаются как обычные собственные ключи, `Object.prototype` не загрязняется (проверено `({}).polluted === undefined`, нормализация отбрасывает неизвестные дома);
  - `loadState` с валидной по схеме формой, но неизвестным типом сущности (`unknown_type`) → исключение из `importSessionState`, при этом `progress` уже заменён (подтверждена частичная мутация, см. P2-1);
  - `saveState` с `nextProductionSeq = 1_000_000_000` проходит валидацию и принимается (см. P2-2).

## Находки

### P0/P1

Нет.

### P2

- **P2-1 — неатомарная загрузка save state: частичное изменение прогресса при отклонённом сейве** (`packages/runtime/src/remake/campaign.ts:755-756`, класс: целостность обработки недоверенного ввода / CWE-20). `OpenLogicCampaign.loadState()` присваивает `this.progress = progress` до `this.session.importSessionState(save.session)`. `remakeCampaignSaveStateSchema` пропускает, например, сущность с `type: "unknown_type"` или чужие `incomeAccumulators` (эти проверки живут только в `importSessionState`), поэтому `importSessionState` бросает исключение после того, как прогресс уже заменён (проверено: `progress.completedMissions`/`finaleReached` из отклонённого сейва остаются в кампании, `loadState` возвращает `false` в debug API). Влияние ограничено локальным состоянием пользователя (не привилегионная граница), но нарушает контракт «отклонённый save не меняет состояние» и даёт рассинхрон прогресса и сессии. **Фикс:** сначала `this.session.importSessionState(...)` (или импорт во временный `OpenLogicSession`/предварительная проверка `rules`, типов сущностей и ресурсов накопителей в `loadState`), и только после успеха присваивать `progress/frame/timeMs/finale/finaleHouseId`; либо откатывать прогресс при исключении.

- **P2-2 — отсутствие верхних границ у числовых полей save state и граница счётчиков seq** (`packages/contracts/src/remake-save-state.ts:202-203`, `packages/contracts/src/open-logic.ts:385,413-416`, `packages/runtime/src/remake/open-logic.ts:1088,1384`; класс: hardening/DoS целостности сохранений / CWE-190, CWE-20). В новых схемах `frame: nonNegativeInt`, `timeMs: nonNegativeNumber` и унаследованное `missionTimeMs: nonNegativeInt` без `.max(...)`: сейв с `frame: 1e308` проходит валидацию, после первого `step()` `timeMs = Math.round(frame * OPEN_LOGIC_FRAME_MS)` становится `Infinity`, и последующий `campaign.saveState()`/`exportSessionState()` падает на `.finite()` (сохранение игры ломается до `reset()`). Аналогично `nextProductionSeq/nextBuiltSeq/nextSpawnSeq` допускают `max = 1_000_000_000`, а `startProduction`/сборка/спавн инкрементируют счётчик (`this.nextProductionSeq++`), после чего `exportSessionState()` не проходит ту же схему. Вектор — только подсунутый/отредактированный save state (локально/через `__remakeDebug.loadState`/контракт-валидатор), без выхода за пределы страницы; это отказ сохранения, не RCE. **Фикс:** задать разумные `.max(...)` для `frame`/`timeMs`/`missionTimeMs` (например, согласованно с `levelFrame`/`OPEN_LOGIC_MAX_FRAMES`-диапазоном) и либо ограничить seq значением `max - 1`, либо не валидировать верхнюю границу на экспорте/клампить счётчик; добавить негативные тесты на `1e308` и `seq = max`.

## Проверенный чек-лист

- **Пути и ФС:** новых файловых операций в шаге нет (`campaign.ts`, `open-logic.ts`, `main.ts` — браузер/чистые вычисления; `contract-migrations.ts` изменён только заменой валидатора `remake-save-state` на `parseRemakeSaveStateDocument`, сканирование `extracted` по-прежнему с лимитами размера/глубины/симлинков и `isInside`). Traversal/symlink-риска не добавлено.
- **Инъекции команд:** не применимо — внешних процессов/`exec`/`child_process` в изменённых файлах нет.
- **Веб/Studio/DOM:** `main.ts` пишет только `textContent`/`document.title`/Canvas; новых `innerHTML`/`insertAdjacentHTML`/URL из недоверенных данных нет. CSP не менялась; `getLastLoadError()` хранит текст ошибки только в `__remakeDebug`, в DOM не выводится. `hud()`/`sanitizeLine` очищают управляющие символы и ограничивают длину строк; строки состояния/сцены берутся из валидированных pack/модели. `loadState` возвращает boolean и ловит исключения (TD-50 закрыт).
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm`/WASM в шаге не появились; кампания и сессия — чистый TS в Runtime без Node-builtins (границы 14/14 зелёные, импорты только `contracts`/соседние модули Runtime). `project.json`/моды не затрагиваются.
- **Валидация и DoS:** схемы `.strict()`, массивы/записи ограничены (сущности 256, производство 256, спавны 64, скрипты 64, переменные 128, ресурсы/накопители 128, дома 64, миссии 64, сообщения 32, строки 128–256); NaN/Infinity отсекаются `.int()`/`.finite()`; `superRefine` проверяет дубли/финальную согласованность. Prototype pollution не проходит (см. негативную проверку). Повтор `selectAdjacentOption/Mission` ограничен числом групп/миссий. Остаточные пробелы — P2-2; JSON-парсеры `parseRemakeCampaignSaveStateJson` без лимита длины строки (как и legacy `parseRemakeSaveStateJson`; в CLI-скане файлы ограничены `CONTRACT_MIGRATION_MAX_JSON_BYTES`, в браузере сейв приходит уже в памяти) — не новый вектор, отмечаю как ограничение.
- **LLM-границы:** не применимо — LLM в шаге не участвует.
- **Сеть/Docker/зависимости:** новых зависимостей, сетевых вызовов, изменений Docker/`opencode.json` нет; `fetch` в `main.ts` прежний (загрузка data/URL ассетов пака).
- **Утечки и юридический периметр:** в диффе нет ROM/байтов реальных ассетов/`workspace/extracted`/приватных ключей/абсолютных пользовательских путей; `campaign.test.ts` использует синтетическую модель и фикстуру; кампания не содержит ROM-полей и внешних URL. `remake-save-state` — локальный формат, публичная web-сборка и правовой контур не расширяются.

## Пробелы тестов безопасности

- Нет негативных тестов на атомарность `loadState`: отклонённый сейв (неизвестный тип сущности/чужой `incomeAccumulators`/несовпадение `rules`) не должен менять `progress`, `frame`, `finale` (P2-1).
- Нет тестов границ `frame`/`timeMs`/`missionTimeMs` (`1e308`, overflow в `Infinity`) и `next*Seq = max` с последующим `startProduction`/`saveState` (P2-2).
- Нет тестов попыток prototype pollution через ключи записей (`__proto__`, `constructor`, `prototype`) в `campaignProgress`/`resources`/`variables`/`incomeAccumulators`/`spawns`/`scripts` и через `parseRemakeSaveStateDocument`.
- Нет тестов на лимит числа записей/длины строк в `openLogicSessionStateSchema`/`campaignProgressSchema` (например, 65 домов, 65 миссий, 129 ресурсов) как регрессии против DoS-раздувания.
- Нет теста, что `loadState` с `missionId: null` и произвольными `optionIndex/missionIndex` не выводит сессию в неконсистентное состояние и что `finale: true` с `session.phase: "defeat"` безопасно обрабатывается.
