# Универсализация 20.3: реальные данные кампании Dune и прогон 27 миссий до финала

- **Дата:** 2027-01-02
- **База:** `8be316c` (шаг 20.2)
- **Окружение:** Node.js v22.23.4; локальный ROM Dune в gitignored `workspace/roms/`; `r2`/LLM/оракул не требуются.
- **Цель:** закрыть TD-148 — извлечь реальные данные кампании Dune (размещения, спавны,
  стартовые кредиты/доход, условия победы/поражения для всех 27 миссий) и автоматически
  прогнать все миссии трёх домов до финала на реальной извлечённой модели.

## Что изменено

1. **Контракт `game-model` v1 (совместимые расширения):**
   - `missions.<id>.resources?` — переопределение стартовых ресурсов миссии поверх
     `model.resources.<id>.initial` (валидируются ключи/пределы, лимит 128 ключей);
     учитывается в `OpenLogicSession` и `createInitialGameModelContext`.
   - `placements[].faction?` — фракция экземпляра поверх фракции типа (один тип может
     быть player/enemy/neutral); учитывается `buildMissionEntities`.
   - `spawns[].units[].faction?` / `buildings[].faction?` — фракция заспавненного
     экземпляра; учитывается `spawnWave`.
2. **Extractor `game-model-extraction` v1:**
   - `missions.scenarioFormat: { kind: "genesis-scenario-v1", unitTypes[], structureTypes[],
     victoryIgnoredBuildings[], houseFactions[],
     spawnTimeMsPerUnit?, repeatMaxWaves? }` — конфиг-управляемый декодер бинарных
     сценариев Genesis (`services/extractor/src/core/scenario-genesis.ts`).
   - Декодер `genesis-scenario-v1` разбирает basic-заголовок, карту/bloom, дома
     (`Q` квота, `C` кредиты, `B` мозг `H`/`C`, `M` лимит), CHOAM/команды, юниты (8),
     структуры `ID` (9 `0x49`) и `GEN` (9 `0x47`), подкрепления (10, время + флаг `+`),
     терминатор `0xffff`; ошибки/лимиты — исключение/предупреждение с text-fallback.
   - В миссии попадают реальные `placements` с `faction` (игрок — дом с `B=H`;
     `house 3` Sandworm — `neutral`), `spawns` с `trigger.time`, `faction`,
     `repeat { everyMs, maxWaves }`, `resources` (стартовые кредиты), квота `Q` и
     `victory`/`defeat` из `LoseFlags`/`WinFlags` через `allOf`/`anyOf`/`not`/
     `entityAlive`/`objectiveComplete` (условия считают все типы зданий, кроме
     `victoryIgnoredBuildings`: concrete/concrete4/wall/turret/r-turret).
   - `entities.overrides.<row>.storage/incomePerSecond` — override хранения/дохода
     здания (валидация ресурсов в конфиге).
   - Отчёт `game-model-extraction`: новые `objectiveConditionKind`
     (`structuresDestroyed`, `resourceOrStructures`) и опциональные поля миссии
     `startingCredits`, `placements`, `spawns`, `loseFlags`, `winFlags`.
3. **Dune-конфиг (`workspace/games-configs/dune.json`):**
   - `remake.gameModel.missions.scenarioFormat` с маппингами 27 типов юнитов и 19 типов
     структур (плиты 0/1 → `null`), `victoryIgnoredBuildings` и `houseFactions`
     (индекс 3 = `neutral`).
   - Карта `arrakis` расширена до 64×64 (реальные packed-позиции до 62×62).
   - Явные модельные параметры кампании (не ROM-данные, evidence `config`):
     `Refinery.incomePerSecond.credits = 300` (пассивный аналог добычи спайса),
     `buildTimeMsPerTick = 50`, `repeatMaxWaves = 1` (однократные волны `+`),
     `spawnTimeMsPerUnit = 1000`.
   - Сценарии `openLogic` синхронизированы с реальными данными: `dune-flow`
     (`credits=990`, камера/выделение по placements), `dune-gameplay` (`credits=985`,
     `concrete` 800 мс и построен до `tick`), `dune-defeat` (поражение без построек
     игрока по `WinFlags=6`), `dune-mission1-defeat` (гибель `const_yard` → поражение);
     `refinery_build` время 4000 мс.
4. **Runtime:** `OpenLogicCampaign.issueOrder`/`startProduction` — публичные делегаты
   к сессии для локального автоигрока/сценариев.
5. **Автоматический локальный прогон:** `tests/dune-campaign.test.ts` +
   `tests/helpers/dune-campaign-runner.ts`. Извлекает модель из ROM (skipIf без ROM),
   проверяет размещения/спавны/кредиты/флаги (27 миссий, 0 warnings) и проходит
   `title → menu → select → briefing → level → … → finale` для atreides/ordos/harkonnen
   детерминированным автоигроком (строит `Refinery`, производит `launcher`, фокусирует
   врага с максимальным `damage/reloadTicks`, обороняет базу радиусом 16 клеток,
   затем атакует считаемые здания).

## Реальные данные Dune (извлечение из ROM)

| Показатель | Значение |
| --- | --- |
| Миссии | 27 (`atreides`/`ordos`/`harkonnen` × 9), `warnings: []` |
| Размещения на миссию | 19..203 (юниты + структуры + стены; плиты SLAB пропущены) |
| Спавны на миссию | 0..15 (подкрепления из секции 10; `repeat.maxWaves = 1`) |
| Стартовые кредиты игрока | 990..2500 (`mission.resources.credits`) |
| Квоты | 1000 (миссия 1), 2700 (миссия 2), 0 (миссии 3–9) |
| Типы целей | `resourceAtLeast`: 3, `resourceOrStructures`: 3, `structuresDestroyed`: 21 |
| Фракции | player = дом с `B=H`; остальные enemy; Sandworm (`house 3`) — neutral |
| Условия | `LoseFlags` 4/5/1, `WinFlags` 6/7/3/19/23 → `victory`/`defeat` без ручных адресов |

## Локальный прогон (автоигрок, итоговые параметры)

| Дом | Миссий пройдено | Кадров суммарно | Финал |
| --- | --- | --- | --- |
| atreides | 9/9 | 36 555 | `finale`, house `atreides` |
| ordos | 9/9 | 42 961 | `finale`, house `ordos` |
| harkonnen | 9/9 | 38 371 | `finale`, house `harkonnen` |
| **Итого** | **27/27** | **117 887** | все три дома |

Все миссии заканчиваются `victory`, поражений/таймаутов нет; прогон детерминирован
(один и тот же порядок кадров/приказов).

## Гейты

- `npm test`: 1377 passed / 20 skipped (111 файлов passed, 1 skipped; включая `tests/dune-campaign.test.ts` с реальным ROM Dune — 3 теста, `tests/game-model-extraction.test.ts` — 11, `tests/open-logic.test.ts` — 18).
- `npm run typecheck`: без ошибок.
- `npm run build`: без ошибок.
- `npm run check:boundaries`: 14/14 passed.
- `npm run docs:check`: `docs/cli.md is up to date`.

## Процесс и безопасность

- **Reviewer:** APPROVE (P0/P1 нет). P2 закрыты сразу: пересчитана сводка open в `docs/tech-debt.md` (дефект 23, hardening 47, тесты 30, улучшение 15, доки 4; всего 119), уточнена семантика сырых `LoseFlags`/`WinFlags` (ключ 7 — условие победы, ключ 8 — завершение/поражение), упрощён `decodeGenesisScenarioMission`, удалено неиспользуемое `victoryIgnoredStructureTypes`, добавлены негативные/лимитные тесты декодера (truncated/trailing/unknown marker/subtype/house field, строки >256, bloom >4096, `MAX_RECORDS`, repeat-флаг, text-fallback, дом вне `houseFactions`, неподдерживаемая локация, позиция вне карты), тесты `createInitialGameModelContext`/`mission.resources` (неизвестный ресурс, лимит 128), `storage`-override и лимит 64 ключей, пустой `scenarioFormat`; комментарий к константам автоигрока.
- **Security:** P0/P1 нет, отчёт `docs/process/security-opencode-20270102-134116.md`. P2 закрыты сразу: `noStructuresCondition` группирует `allOf` по 16 условий (лимит схемы), предупреждения декодера сценария ограничены 64 на миссию, цикл миссий автоигрока ограничен `totalMissions`, убраны `victoryIgnoredStructureTypes` и плейсхолдеры из истории, добавлены тесты `MAX_RECORDS`/129 ресурсов/пустого `scenarioFormat`.
- **Финальные гейты после P2-правок:** `npm test` 1377 passed / 20 skipped, `npm run typecheck`, `npm run build`, `npm run check:boundaries` 14/14, `npm run docs:check` — зелёные.
