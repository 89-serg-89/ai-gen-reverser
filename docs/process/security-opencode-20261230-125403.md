# Повторная проверка безопасности шага 17.6 (20261230-125403)

## Вердикт

Замечания первой проверки (`docs/process/security-opencode-20261230-124845.md`) устранены: **P0/P1 нет, открытых P2 нет**. P1-1 закрыт явным allowlist типов `StudioEdit` для LLM-ассистента с двойной проверкой (zod `refine` на входе и проверка перед `applyStudioEdit`) и негативными тестами; P2-1 закрыт учётом `2 * totalFrames` против бюджета `200_000` (before+after); P2-2 закрыт ограничением удаления override-change собственным слоем `layer:studio-logic-override`. Дополнительно добавлены тесты prototype-pollution (`__proto__`/`constructor`), которые проходят. Новых блокирующих находок при перепроверке кода и тестов не обнаружено.

## Область проверки

- **Шаг ROADMAP:** 17.6 (повторная проверка после исправлений; база — рабочее дерево от HEAD `152052f` + untracked `services/studio/src/logic-regression.ts`, `tests/studio-logic.test.ts`, `knowledge/studio-logic.md`).
- **Проверенные изменения относительно первой проверки:**
  - `services/studio/src/studio-assistant.ts` — `STUDIO_ASSISTANT_EDIT_TYPES` (`:467-482`), `isAssistantAllowedStudioEdit` (`:484-486`), `assistantStudioEditSchema = studioEditSchema.refine(...)` (`:488-494`), подключение в `studioAssistantProposalSchema` (`:501-505`), повторная проверка в `runStudioAssistant` перед `applyStudioEdit` (`:926-932`), обновлённые `STUDIO_ASSISTANT_SYSTEM_PROMPT` (`:373-374`) и `STUDIO_ASSISTANT_RESPONSE_SCHEMA` (`:418-421`).
  - `services/studio/src/logic-regression.ts:278-288` — `if (totalFrames * 2 > STUDIO_LOGIC_REGRESSION_MAX_TOTAL_FRAMES)` с сообщением `before+after`.
  - `services/studio/src/studio-edit.ts` — `planLogicOverrideEdit` (`logic-override-remove` ищет change только в слое `layerIdFor("overrides", "logic")` с проверкой `kind === "overrides"`; чужие слои не трогаются).
  - `knowledge/studio-assistant.md`, `knowledge/studio-logic.md`, `tests/studio-assistant.test.ts`, `tests/studio-logic.test.ts`.
- **Гейты:** таблица `reviewer` в промпте не передана (со слов main-агента полный набор зелёный: `npm test` 1341 passed/20 skipped, `typecheck`, `build`, `boundaries` 14/14, `docs:check`). Точечно перепроверено: `npm test -- tests/studio-logic.test.ts tests/studio-assistant.test.ts` — 35 passed; `npm run check:boundaries` — 14/14 passed. Зависимости/лок-файл не менялись.

## Статус замечаний первой проверки

- **P1-1 (LLM → `logic-override-set`, произвольный исполняемый код) — ЗАКРЫТ.**
  - Allowlist `STUDIO_ASSISTANT_EDIT_TYPES` содержит только `palette-color`, `sprite-properties`, `sprite-frame`, `sprite-animation-duration`, `level-cell`, `level-tile-pixel`, `level-palette-color`, `level-spawn`, `track-title`, `track-loop`, `track-duration`, `text-value`, `binding-set`, `binding-remove`; ни одного `logic-*` (в т.ч. `logic-override-set`/`logic-override-remove`).
  - `studioAssistantProposalSchema.actions[].edit` использует `assistantStudioEditSchema` с `refine`, поэтому `parseStudioAssistantProposal` отклоняет `logic-override-set`/`logic-override-remove`/`logic-mission-variable` (`StudioAssistantError` 422) — даже при `strict: false` у LLM-схемы.
  - В `runStudioAssistant` перед `applyStudioEdit` добавлена повторная проверка `isAssistantAllowedStudioEdit` (defense-in-depth; отказ действия, код не попадает в `project.json`).
  - Промпт и `STUDIO_ASSISTANT_RESPONSE_SCHEMA` дополнены `text-value` и оговоркой о недоступности `logic-*`; `knowledge/studio-assistant.md` закрепляет правило «LLM не пишет override/патчи логики».
  - Негативные тесты (`tests/studio-assistant.test.ts`): парсинг отклоняет `logic-override-set`/`logic-override-remove`; `runStudioAssistant` с `logic-override-set` отклоняется 422; `text-value` допускается. Проверено запуском (35 passed).
- **P2-1 (бюджет регрессии не учитывал before+after) — ЗАКРЫТ.** `totalFrames * 2 > 200_000`, сообщение с `before+after`; `knowledge/studio-logic.md` обновлён; тест на превышение (4×60 000 кадров → 480 000 > 200 000) проходит.
- **P2-2 (`logic-override-remove` трогал чужие overrides-слои) — ЗАКРЫТ.** Поиск change ограничен `layer:studio-logic-override` и `kind === "overrides"`; тест с ручным слоем `layer:custom-overrides` ожидает `Unknown override` и сохранность чужого change.
- **Дополнительно:** тесты `logic-mission-variable` с `missionId: "__proto__"` и `logic-type-stat` с `typeId: "constructor"` ожидают `StudioEditError` (валидируется `parseStudioEdit` в `applyStudioEdit:1264`; `identifierSchema` не допускает `__proto__`, `isJsonObject` отсекает унаследованные функции). Проходят.

## Проверенный чек-лист (дельта)

- **Пути и ФС:** без изменений относительно первой проверки — новых файловых операций нет, preview/override/regression работают in-memory; `logic-override-remove` теперь ещё уже по области. **OK.**
- **Инъекции команд:** новые `exec`/shell-вызовы отсутствуют. **Не применимо.**
- **Web/Studio:** CSP, `escapeHtml`/`attr`, `textContent`/`createElement`, same-origin/метод/Content-Type/лимиты тел не менялись; новых XSS/CSRF-векторов нет. **OK.**
- **Исполнение недоверенного кода:** `eval`/`new Function`/`vm` в Studio/Runtime не добавлены; LLM-путь к произвольному коду (`logic-override-set`) закрыт allowlist; ручной override остаётся доверенным вводом пользователя через Studio UI/`/api/edit` (`provenance: manual`). **OK.**
- **Валидация и DoS:** allowlist-типы `edit` проходят существующие zod-схемы; `text-value` ограничен `identifierSchema`/`max(2048)`, путь/код не вносит; бюджет регрессии теперь соответствует фактическому объёму before+after (≤100k кадров на проход, ≤200k суммарно); prototype-pollution закрыт и покрыт тестами. **OK.**
- **LLM-границы:** ответ LLM валидируется zod с allowlist; `hook-set` по-прежнему проходит `validateAssistantHookHandler`; `logic-override-set/remove` недоступны ассистенту; ключи/секреты не логируются. **OK.**
- **Сеть, Docker, зависимости:** без изменений; `package.json`/lock не трогались; `scripts/mcp-browser.mjs` — dev-only. **OK.**
- **Утечки и юридический периметр:** новых ROM/байтов ассетов/golden/абсолютных путей/секретов в диффе нет; `dune.json` — только метаданные сценариев. **OK.**
- **Границы пакетов:** `npm run check:boundaries` — 14/14; новых импортов вне графа нет. **OK.**

## Остаточные пробелы тестов безопасности (не блокируют)

- Нет интеграционного теста «LLM-ответ → `/api/assistant` → `project.json` не содержит override-слоя» (сейчас покрыто на уровне `parseStudioAssistantProposal`/`runStudioAssistant`; HTTP-тест был бы полезен).
- Нет теста, что `isAssistantAllowedStudioEdit` reject-ит каждый `logic-*` тип (сейчас перечислены `logic-override-set`/`logic-override-remove`/`logic-mission-variable`; полный перебор по `STUDIO_ASSISTANT_EDIT_TYPES`/`studioEditSchema` был бы дешёвым regression-guard'ом).
- Нет теста на автоматическую регрессию в `/api/edit` при превышении бюджета (ожидается `logicRegressionError` и сохранение правки); unit-тест на `runStudioLogicRegression` есть.
