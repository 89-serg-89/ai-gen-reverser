# Security review (повторная) — шаг 18.1, исправления P2

- **Вердикт:** P0/P1 нет. **P2-1 закрыт** (проверено по коду и тесту): `OpenLogicCampaign.loadState()` теперь сначала вызывает `this.session.importSessionState(save.session)` и только после успеха присваивает `progress/frame/timeMs/previousInputMask/finale/finaleHouseId` (`packages/runtime/src/remake/campaign.ts:755-763`), поэтому отклонённый сейв не оставляет частично применённых изменений; в `tests/campaign.test.ts` добавлен тест «отклонённый сейв не меняет snapshot/прогресс». **P2-2 закрыт по основной части**: введены `REMAKE_SAVE_STATE_MAX_FRAME=1e9`/`REMAKE_SAVE_STATE_MAX_TIME_MS=1e12` для legacy и кампанийного save state, `OPEN_LOGIC_MAX_MISSION_TIME_MS=1e12` в `openLogicState`/ожиданиях/начальном состоянии, счётчики `next*Seq` закольцовываются через `takeSequence` на границе `openLogicSessionMaxSeq=1e9` (тест с `next*Seq=1e9`, производством и постройкой покрывает закольцовывание и отсутствие выхода за `max`). Остался один узкий остаточный P2 того же класса: допустимые схемой максимумы `frame`/`missionTimeMs` не клампятся при инкременте в `step()`, поэтому сейв ровно на границе ломает следующий `saveState()`. Блокирующим не является, код не правил.

## Область повторной проверки

- Диапазон: рабочее дерево относительно HEAD `22d0be7`.
- Файлы правок: `packages/contracts/src/{open-logic,remake-save-state}.ts`, `packages/runtime/src/remake/{open-logic,campaign}.ts`, `tests/campaign.test.ts` (проверены места исправлений и новые тесты).
- Гейты: из сообщения main-агента (typecheck, точечные 6 файлов 99 passed/3 skipped, полный `npm test` 1358 passed/20 skipped, build/boundaries/docs:check) — не перезапускал.
- Точечная негативная проверка (node по `dist`): сейв с `frame = 1_000_000_000` → один `step(0)` → `campaign.saveState()` бросает `frame: Number must be less than or equal to 1000000000`; сейв с `session.state.missionTimeMs = 1_000_000_000_000` (phase `level`) → `step(0)` → `saveState()` бросает `missionTimeMs: Number must be less than or equal to 1000000000000`. Подтверждает остаточный P2-3.

## Находки

### P0/P1

Нет.

### P2

- **P2-3 (остаток P2-2, hardening/целостность save) — значения на верхней границе схемы инкрементируются за `max`** (`packages/runtime/src/remake/campaign.ts:571-572`, `packages/runtime/src/remake/open-logic.ts:2226`, схемы `packages/contracts/src/open-logic.ts:400` и `packages/contracts/src/remake-save-state.ts:15,207`; CWE-20/CWE-190). `REMAKE_SAVE_STATE_MAX_FRAME`/`OPEN_LOGIC_MAX_MISSION_TIME_MS` допускаются валидацией, но `campaign.step()` делает `this.frame += 1` (и `timeMs = Math.round(frame * OPEN_LOGIC_FRAME_MS)`), а `OpenLogicSession.step()` — `missionTimeMs = Math.round(missionTimeMs + OPEN_LOGIC_FRAME_MS)` без `Math.min(MAX, ...)`. Сейв, загруженный ровно на границе (или легитимный сейв после очень долгой игры/подменённый), после следующего кадра не проходит собственную схему на экспорте: `__remakeDebug.saveState()`/`campaign.saveState()`/`exportSessionState()` бросают исключение, сохранение недоступно до `reset()`. Вектор локальный (редактированный save state/`loadState`), эффект — отказ сохранения, не RCE/утечка; достижимо только на границе (1e9 кадров ≈ 1.9 года игры / 1e12 мс). **Фикс:** клампить `missionTimeMs` при инкременте (`Math.min(OPEN_LOGIC_MAX_MISSION_TIME_MS, ...)`) и `frame`/`timeMs` в `campaign.step()` (или допускать инкремент за `max` на `max + запас`/считать `timeMs` из `frame` с клампом); добавить негативные тесты на загрузку с `frame = MAX` и `missionTimeMs = MAX` + `step` + `saveState`.
- **P2-1 — закрыт.** Атомарность подтверждена: `importSessionState` вызывается до присваивания любых полей кампании (`campaign.ts:757-763`); проверок после него, способных бросить, нет. Тест в `tests/campaign.test.ts:666+` сравнивает `snapshot()` до/после отклонённого сейва.
- **P2-2 — закрыт (кроме остатка P2-3).** Верхние границы добавлены в обе схемы и в `openLogicState`/ожидания/начальное состояние; `takeSequence` корректен: при `current >= openLogicSessionMaxSeq` возвращает `current` и ставит счётчик в `1`, циклы `while (usedIds.has(id))` ограничены числом занятых id (≤256 производства/сущностей), бесконечного цикла нет; тест проверяет `next*Seq = 1e9` → экспорт с `nextProductionSeq = 1`, `nextBuiltSeq = 1`, `nextSpawnSeq = 1_000_000_000` и созданную сущность. Остаточная граница — P2-3.

## Проверенный чек-лист (дельта)

- **Пути/ФС, команды, сеть/Docker/зависимости, LLM, утечки/правовой контур:** без изменений — новых операций/импортов/зависимостей в правках нет, границы пакетов не нарушены (runtime только `contracts`/соседние модули, без Node-builtins).
- **DOM/XSS/CSP:** без изменений — `main.ts` не менялся относительно предыдущей проверки (только `textContent`/Canvas).
- **Недоверенный save state:** валидация zod `.strict()` с лимитами сохранена; новые `.max(...)` закрывают неограниченные числа; prototype pollution по-прежнему отсекается (`identifierSchema`, `Object.hasOwn`/`defineProperty`); `takeSequence` не даёт выйти за `max` счётчикам. JSON-парсеры без лимита длины строки — прежнее ограничение (не новый вектор; CLI-скан ограничен `CONTRACT_MIGRATION_MAX_JSON_BYTES`).
- **Юридический периметр:** новых ROM/ассетов/URL/абсолютных путей в диффе нет; тесты синтетические.

## Пробелы тестов безопасности (остаток)

- Нет негативных тестов на граничные значения `frame = REMAKE_SAVE_STATE_MAX_FRAME` и `missionTimeMs = OPEN_LOGIC_MAX_MISSION_TIME_MS` с последующим `step()` + `saveState()` (P2-3).
- Остальные пункты из отчёта `security-opencode-20261230-141234.md` (prototype pollution через ключи записей, лимиты 65 домов/миссий/129 ресурсов, `missionId: null` + произвольные индексы, `finale: true` + `phase: "defeat"`) остаются непокрытыми тестами; новых уязвимостей по ним не найдено.
