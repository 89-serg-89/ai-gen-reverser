# Повторная проверка безопасности шага 17.5 (после исправления P2)

## Вердикт

Замечания предыдущего отчёта закрыты корректно, новых блокирующих уязвимостей (P0/P1) и новых P2 не выявлено. `validateFunctionDispatchPlan` теперь проверяет инварианты `ok`-плана по режиму (`open` → `openLogicId`+`openLogicAsset`; `override` → `overrideId`+`asset`, в `published-remake` только поверх `requestedImplementation: "open"`; `native` → `coreArtifact` и только `local-oracle`; `unresolved` в `ok`-плане запрещён), `resolveFunctionDispatchPlan` без явного `mode` работает fail-closed в `published-remake`, сопоставление override по адресу переведено на числовое сравнение (`compareHexAddress`) без ослабления политики (override поверх `native` по-прежнему отклоняется в `published-remake`). Агрегатный бюджет скриптов/правил зафиксирован в обновлённой записи TD-144 как открытый долг (dev-only потребитель).

## Область проверки

- **Шаг ROADMAP:** 17.5 (повторная проверка после исправлений).
- **Диапазон ревизий:** рабочее дерево относительно `7286147` (`git diff 7286147` + untracked `packages/contracts/src/function-dispatch.ts`, `packages/runtime/src/remake/function-dispatcher.ts`, `tests/function-dispatch.test.ts`, `knowledge/function-dispatch.md`, отчёты `docs/process/security-opencode-20261230-113658.md` и настоящий).
- **Ключевые проверенные изменения:** `packages/contracts/src/function-dispatch.ts` (схема плана, `resolveFunctionDispatchPlan`, `matchesOverride`), `packages/contracts/src/base-pack.ts` (экспорт `compareHexAddress` с комментарием), `packages/runtime/src/remake/function-dispatcher.ts` (без изменений логики, совместим с новым валидатором), `tests/function-dispatch.test.ts` (негативные тесты на рукотворный `ok`-план, fail-closed дефолт, числовое сравнение адресов), `docs/tech-debt.md` (TD-144 дополнен, TD-145 заведён на остаточные пробелы тестов), `knowledge/function-dispatch.md`.
- **Гейты (из сообщения main-агента, не перезапускались):** `npm test` 1323 passed / 20 skipped, `npm run typecheck`, `npm run build`, `npm run check:boundaries` 14/14, `npm run docs:check` — зелёные. Зависимости/лок-файлы не менялись → `npm audit --omit=dev` не требовался.
- **Точечные проверки:** по коду прослежены новые ветки `superRefine` против всех путей `resolveFunctionDispatchPlan` (включая `local-oracle` с native/override и `published-remake` с override поверх open) и против runtime-диспетчера; проверено, что `compareHexAddress` не превращает невалидные/`NaN`-адреса в совпадение (`NaN === 0` → `false`, адреса валидируются схемами Base Pack/override); в диффе нет новых секретов, абсолютных путей, ROM/ассетов.

## Статус находок предыдущего отчёта

- **P2-1 (`validateFunctionDispatchPlan` не проверял политику; `mode` fail-open)** — **закрыто.** `packages/contracts/src/function-dispatch.ts:77-109` проверяет инварианты `ok`-плана; `:165-166` — дефолт `published-remake` (fail-closed). Негативные тесты `tests/function-dispatch.test.ts:348-396` покрывают fail-closed, `native` в `ok`-плане `published-remake`, `override` поверх `native`, неполный `open` и числовое сопоставление адреса `0x200`. `GameFunctionDispatcher` по-прежнему дополнительно блокирует `native` вне `local-oracle` (`function-dispatcher.ts:91-97`). Остаточные пробелы тестов на лимиты/ветку warning вынесены в TD-145.
- **P2-2 (агрегатная стоимость `stepMissionScripts`/`evaluateMissionRules`)** — **перенесено в реестр долга:** `docs/tech-debt.md` TD-144 дополнен описанием `stepMissionScripts` (`spawnContext` до 256 снимков на condition-скрипт ≤64) и `evaluateMissionRules` (≤128 узлов каждый кадр), ссылка на `security-opencode-20261230-113658.md` P2-2; условие активации — недоверенные сценарии/модели в продуктовом потребителе (сейчас dev-only).

## Новые находки P0/P1/P2

Нет. Изменения не добавляют исполнения недоверенного кода, ФС/сетевых операций, новых зависимостей или расширения юридического периметра; числовое сравнение адресов безопасно при валидированных hex-адресах и не обходит проверку `requestedImplementation === "open"` в `published-remake`.

## Проверенный чек-лист (дельта)

- **Пути/ФС, команды, Web/Studio, LLM, сеть/Docker/зависимости, утечки:** без изменений относительно полного отчёта `security-opencode-20261230-113658.md`; новых путей/выводов/секретов в диффе исправлений нет.
- **Исполнение недоверенного кода / обход политики диспетчера:** рукотворный `ok`-план `published-remake` с `native`/`unresolved`/`override` поверх `native` отклоняется валидатором; `local-oracle` допускает `native` только с `coreArtifact`; `resolveFunctionDispatchPlan` без `mode` не даёт разрешающего плана. Замечаний нет.
- **Валидация/DoS:** новые проверки схемы линейны и ограничены лимитами `entries` ≤10 000 и `violations` ≤2048; новых неограниченных циклов нет. Остаток по DoS — TD-144 (учтено).

## Пробелы тестов безопасности (остаточные, зарегистрированы)

Зафиксированы в TD-145: клампы `setVariable`/лимит 128 переменных, лимит 32 сообщений и «последние 4» в HUD, предел хранения для `addResource`/`collectResource`, ветка warning `Function dispatch: ...` для `local-build`/`own-rom-build` и `entries.max(10_000)` при >10k функций разметки.
