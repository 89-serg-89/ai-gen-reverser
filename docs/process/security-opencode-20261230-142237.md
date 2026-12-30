# Security review (финальная) — шаг 18.1, закрытие остаточного P2-3

- **Вердикт:** P0/P1/P2 в коде шага 18.1 не осталось — все три ранее найденных P2 (P2-1 атомарность `loadState`, P2-2 границы `frame`/`timeMs`/`missionTimeMs`/`next*Seq`, остаточный P2-3 инкремент за `max`) подтверждённо исправлены и закреплены тестами. Новых уязвимостей правки не вносят: семантика сохранена (клампы монотонны, `finale` только поверх `victory`), файловых/сетевых/командных/DOM-операций и новых зависимостей нет. Блокирующих замечаний нет.

## Область проверки

- Диапазон: рабочее дерево относительно HEAD `22d0be7`.
- Проверенные правки: `packages/runtime/src/remake/campaign.ts` (клампы `frame`/`timeMs` в `step`, порядок в `loadState`), `packages/runtime/src/remake/open-logic.ts` (клампы `missionTimeMs`/`levelFrame` в `step`, `takeSequence`), `packages/contracts/src/{remake-save-state,open-logic}.ts` (границы полей, `finale ⇒ session.state.phase === "victory"`), `tests/campaign.test.ts` (новые негативные/граничные тесты).
- Гейты: по сообщению main-агента после правок — typecheck/build, `check:boundaries` 14/14, `docs:check`, `npm test` 1359 passed / 20 skipped (110 файлов passed / 1 skipped); повторно не запускал.
- Дополнительная негативная проверка не потребовалась: граничный сценарий `frame = MAX`, `timeMs = MAX`, `missionTimeMs = MAX`, `levelFrame = MAX` → `step(0)` → `saveState()` теперь покрыт тестом `tests/campaign.test.ts:734-756` (ожидает валидный сейв с сохранением значений на границе), а отклонение `finale: true` при `session.state.phase !== "victory"` — тестом `:715-732`.

## Статус находок

- **P0/P1:** нет.
- **P2-1 (атомарность `loadState`)** — закрыт: `this.session.importSessionState(save.session)` (`campaign.ts:762`) выполняется до присваивания `progress/frame/timeMs/previousInputMask/finale/finaleHouseId` (`763-768`); после импорта бросающих операций нет. Тест «отклонённый сейв не меняет snapshot/прогресс» (`tests/campaign.test.ts:666-698`) проверяет и `snapshot()`, и `progressView`.
- **P2-2 (верхние границы чисел и счётчиков)** — закрыт: `REMAKE_SAVE_STATE_MAX_FRAME=1e9`, `REMAKE_SAVE_STATE_MAX_TIME_MS=1e12`, `OPEN_LOGIC_MAX_MISSION_TIME_MS=1e12` применены в legacy- и кампанийной схемах, состоянии/ожиданиях/начальном состоянии; `takeSequence` закольцовывает `next*Seq` на `openLogicSessionMaxSeq=1e9` (циклы `while (used)` ограничены ≤256 занятыми id, бесконечного цикла нет). Тесты: границы `1_000_000_001` отклоняются (`:700-713`), `next*Seq = 1e9` с производством/постройкой (`:965-989`), лимиты `>64` домов, `__proto__`, `>128` накопителей (`:758-780`).
- **P2-3 (остаток: инкремент за `max`)** — закрыт: `campaign.step()` клампит `frame = Math.min(REMAKE_SAVE_STATE_MAX_FRAME, frame + 1)` и `timeMs = Math.min(REMAKE_SAVE_STATE_MAX_TIME_MS, Math.max(timeMs, Math.round(frame * OPEN_LOGIC_FRAME_MS)))` (`campaign.ts:573-577`, монотонно, без отката назад); `OpenLogicSession.step()` клампит `missionTimeMs ≤ OPEN_LOGIC_MAX_MISSION_TIME_MS` и `levelFrame ≤ openLogicSessionMaxSeq` (`open-logic.ts:2226-2233`). Тест `:734-756` подтверждает, что после `loadState` на границе и `step(0)` `saveState()` валиден и значения остаются на границе. Дополнительно `remakeCampaignSaveStateSchema` требует `phase === "victory"` при `finale: true` (согласованность с реальным переходом кампании: финал наступает из `victory`, сессия остаётся в `victory`; тест `:715-732`).

## Проверенный чек-лист (дельта)

- **Пути/ФС, команды, сеть/Docker/зависимости, LLM, утечки/правовой периметр:** без изменений — правки только в чистых модулях `contracts`/`runtime` и тестах; новых импортов Node/зависимостей/URL/ROM/путей нет; границы пакетов не нарушены.
- **DOM/XSS/CSP:** `main.ts` относительно предыдущей проверки не менялся (только `textContent`/Canvas, `loadState` возвращает boolean и не выводит ошибку в DOM).
- **Недоверенный save state:** `.strict()`-схемы с лимитами сохранены; новые проверки `finale ⇒ victory`, границы чисел и клампы закрывают отказ сохранения на границе; prototype pollution отсекается (`identifierSchema` запрещает `__proto__`, доступ через `Object.hasOwn`/`defineProperty` — подтверждено тестом). JSON-парсеры без лимита длины строки — прежнее ограничение (не новый вектор; CLI-скан ограничен `CONTRACT_MIGRATION_MAX_JSON_BYTES`).
- **Юридический контур:** тесты синтетические, новых ROM/ассетов/внешних адресов в диффе нет.

## Остаточные пробелы тестов (не блокируют, не P2 кода)

- Нет отдельных тестов на prototype pollution для ключей `resources`/`variables`/`spawns`/`scripts`/`incomeAccumulators` (кроме `houses.__proto__`) и на `missionId: null` с произвольными `optionIndex/missionIndex`; новых уязвимостей по этим путям при проверке кода не найдено.
