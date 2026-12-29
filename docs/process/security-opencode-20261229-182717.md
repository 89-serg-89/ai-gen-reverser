# Безопасность шага 17.1 (повторная проверка после P2-исправлений)

- **Дата:** 2026-12-29
- **Диапазон ревизий:** `5a1e7dc..рабочее дерево` (HEAD = `5a1e7dc`, изменения не закоммичены)
- **Роль:** security (read-only; единственный созданный файл — этот отчёт)
- **Предыдущий отчёт:** `docs/process/security-opencode-20261229-182315.md` (P0/P1 нет; P2-1..4)
- **Гейты (по данным main-агента / таблице reviewer):** `npm test` 104 passed / 1 skipped (1272 passed / 17 skipped), `npm run typecheck`, `npm run build`, `npm run check:boundaries` 14/14, `npm run docs:check` — зелёные. Зависимости/лок-файл не менялись → `npm audit --omit=dev` не требовался; полный набор гейтов не перезапускался (протокол).
- **Точечные проверки:**
  - Репро на пересобранном `packages/contracts/dist/game-model.js`: `not` × 2000 → `validateGameModel` возвращает `{ success: false }` с `condition nesting exceeds maximum depth 8` (без `RangeError`); `evaluateGameModelMission`/`createInitialGameModelContext`/`resolveGameModelScenes` с `"toString"`/`"constructor"` → `Unknown mission ...`; `variables` из 200 ключей → `success: false`; JSON > 2 000 000 байт в `parseGameModelJson` → `document exceeds 2000000 bytes`.
  - Прочитаны изменённые участки `game-model.ts` (preflight, `boundedRecord`, `Object.hasOwn`-поиски, лимит JSON), `remake-export.ts` (лимит байтов перед `JSON.parse`), `generic.ts` (`selectGameModelMission`), `docs/tech-debt.md` (TD-138), новые тесты в `tests/game-model.test.ts` (15 `it`).

## Вердикт

**APPROVE (P0/P1/P2 нет — все замечания предыдущего отчёта закрыты).** P2-1..3 исправлены и покрыты тестами, P2-4 перенесён в реестр долга как TD-138. Новых векторов исправления не внесли: лимиты/поиски реализованы в браузерно-безопасном `contracts` без Node-builtins и без игровых ветвлений.

## Подтверждение закрытия P2

1. **P2-1 (рекурсия до `superRefine`) — исправлено.** `packages/contracts/src/game-model.ts:958-1030` — итеративный `preflightGameModel` (стек, без рекурсии) проверяет глубину (`GAME_MODEL_MAX_CONDITION_DEPTH = 8`) и число узлов (`GAME_MODEL_MAX_CONDITION_NODES = 128`) по всем местам использования `gameModelConditionSchema`: `objectives[].condition/failCondition`, `victory/defeat.conditions`, `spawns[].trigger.condition`, вызывается до `safeParse` в `validateGameModel`/`parseGameModel` (`:1032-1048`). Циклические JS-объекты (не JSON) ограничиваются счётчиком узлов. Невалидные типы лишь пропускаются preflight и остаются на zod. Тест `not×2000` добавлен (`tests/game-model.test.ts:531-541`). Остаточное: экспортируемая `gameModelConditionSchema` сама по себе (при использовании в обход `validateGameModel` в 17.2+) по-прежнему не имеет структурного лимита — но публичные точки входа контракта (`validateGameModel`/`parseGameModel`/`parseGameModelJson`) защищены; отдельного замечания не завожу (не эксплуатируется в текущем коде).
2. **P2-2 (поиск по `Object.prototype`) — исправлено.** `Object.hasOwn` применён в `resolveGameModelScenes` (`:1074`), `evaluateGameModelMission` (`:1296`), `createInitialGameModelContext` (`:1343`), `evaluateGameModelCondition` (`:1178-1185` — карта, `resources`, `collectedResources`, `variables`, `objectives`), `selectGameModelMission` (`generic.ts:178-182`); в `superRefine` проверка карты (`:823-824`). Прочих сырых `model.*[...]`/`context.*[...]` поисков в `game-model.ts` нет (grep). Тесты на `toString`/`constructor` для миссий и оценочных карт добавлены (`tests/game-model.test.ts:555+`).
3. **P2-3 (лимиты записей/размера) — исправлено.** `boundedRecord` (`:33-47`) с `Object.keys(...).length` применён к `cost` (64), `stats` (64), `terrain` (64), `storage`/`incomePerSecond` (64), `variables` (128), `maps` (32), `resources` (128), `units` (512), `buildings` (256), `missions` (64); `parseGameModelJson` (`:1050-1056`) отклоняет текст > `GAME_MODEL_MAX_JSON_BYTES = 2_000_000` (защита от двойного счёта: `text.length` и UTF-8 байты через `TextEncoder`); Builder проверяет `gameModelBuffer.length > GAME_MODEL_MAX_JSON_BYTES` до `JSON.parse` (`remake-export.ts:1448-1451`) с warning-фолбэком; Studio/Browser идут через `parseGameModelJson` → лимит действует и там. Тесты на >64 `stats` и >2 МБ JSON добавлены.
4. **P2-4 (`readExtractedSource` realpath до корня `extracted/`) — вынесено в `docs/tech-debt.md` TD-138** (hardening, pre-existing; новая ветка `game_model` наследует то же поведение, меж-игровой выход за `extracted/` исключён, сверка `game` сохранена). Приемлемо по протоколу P2-триажа.

## Проверенный чек-лист (повторно по изменённым местам)

- **Пути/ФС:** новых путей/записей нет; Builder-ветка `game-model` — прежний path-guard, фиксированный путь и имя ассета; TD-138 фиксирует pre-existing область. **P0/P1 нет.**
- **Инъекции/исполнение кода:** изменений нет (`eval`/`new Function`/`exec`/shell не добавлены); `game-model.ts` — только `zod` и чистые функции, `Object.hasOwn`/`TextEncoder` — стандартные браузерно-безопасные API. **Чисто.**
- **XSS/утечки:** новых строк в HTML не добавлено; предупреждения Builder/Studio по-прежнему экранируются (`escapeHtml`), Runtime — Canvas/`textContent`. **Чисто.**
- **Валидация/DoS:** все три P2 закрыты (см. выше); `.strict()`/identifier-regex/прото-поллюшен-защита сохранены. **Чисто.**
- **Юридический периметр/секреты:** в диффе только исходники/тесты/доки/реестр; секретов, абсолютных путей, ROM/golden-байтов нет; TD-138 — строка в реестре без данных. **Чисто.**
- **Границы пакетов:** `game-model.ts` без Node-builtins; импорты прежние; `check:boundaries` 14/14. **Чисто.**
