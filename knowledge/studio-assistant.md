# ИИ-ассистент Studio (этап 13.6)

Ассистент Studio предлагает изменения игры поверх неизменяемой Base Pack,
работает **только** с Base Pack, разметкой изменяемости (`markup`) и Mod SDK v0
(без ROM, произвольных файлов, сети из Studio и без прямого доступа к LLM вне
Extractor). Каждое действие применяется к Project и подтверждается
детерминированным headless-прогоном; не прошедшие подтверждение действия
отклоняются и в `project.json` не попадают.

## Границы и поток данных

```text
Studio UI (POST /studio/<game>/api/assistant)
  -> StudioAssistantModel.complete(system, prompt, context, responseSchema)   // внедряется CLI-слоем
  -> zod-валидация ответа модели (studioAssistantProposalSchema)
  -> действие за действием:
       applyStudioEdit / слой layer:studio-hooks (provenance source: "llm")
       -> runStudioHeadless (GameRuntime + SDK-хуки, 2 прогона, digest)
       -> accepted (сохраняется в Project) | rejected (reason/headless)
  -> (apply=true) saveStudioProject -> remake/project.json
```

- **LLM-граница:** Studio (`services/studio`) не импортирует Extractor и не
  содержит LLM-клиента. Интерфейс `StudioAssistantModel` описан в
  `services/studio/src/studio-assistant.ts`; в `src/index.ts` адаптер собирается
  через `createOptionalLLM()` (Extractor) и передаётся в
  `startWebServer({ assistantModel })`. Если `OPENAI_API_KEY` не задан, сервер
  отвечает `503` на POST и `available:false` на GET.
- **Контекст** (`buildStudioAssistantContext`, `schemaVersion: 1`,
  `scope: "base-pack+markup+sdk"`):
  - Base Pack: сцены, палитры (линии цветов), спрайты (ID, палитра, размеры,
    кадры/анимации из метаданных базовых ассетов), уровни (размеры, палитры,
    слои, spawn из JSON уровня), звук (треки/SFX/патчи), метаданные ассетов, open
    functions, паспорт качества;
  - разметка: `entities`, `functions`, `bindings`, `events`, `hooks` (выбранные
    поля, лимит 200 элементов на список, 64 поля/кадра на сущность/спрайт);
  - SDK: allowlist `MOD_HOOK_REGISTRY` (`point`, разрешённые `kinds`,
    описание), лимиты действий/размера handler'а, правила handler'а;
  - текущий Project: только сводка слоёв (ID/kind/name/enabled/provenance/
    targetId), без содержимого ассетов.
  - В контекст не попадают ROM-поля, байты ассетов и пути вне Base Pack.
- **Ответ модели** — JSON `{ message, actions[] }`, валидируется zod
  (`studioAssistantProposalSchema`), допускается fenced ```json```/ведущий текст
  до первого `{`. Лимит действий — 32 (`maxActions`).
  Невалидный JSON/схема → `StudioAssistantError` (422); ошибка вызова модели →
  502; пустой/слишком длинный запрос (>4000 символов) → 400.

## Действия

| `kind` | Содержимое | Применение |
| --- | --- | --- |
| `edit` | `edit: StudioEdit` из явного allowlist `STUDIO_ASSISTANT_EDIT_TYPES` (типы редакторов 13.4/16.2/16.4: палитра, спрайт/кадр/анимация, уровень/палитра/spawn, трек, текст, bindings; **без** `logic-*`, включая `logic-override-set`/`logic-override-remove` с произвольным кодом) | `applyStudioEdit` с `provenance { source: "llm", tool: "studio-assistant" }`; сухой прогон preview + `parseRemakePack`; тип вне allowlist отклоняется `studioAssistantProposalSchema` (422) и повторно проверяется перед применением |
| `hook-set` | `id?` (`hook:<name>`), `name`, `point`, `hookKind` (`before`/`after`), `handler` (JS-функция строкой ≤ 8192 байт), `targetId?`, `description?` | слой `layer:studio-hooks` (kind `hooks`), change `set`; замена одного и того же hook id |
| `hook-remove` | `id` существующего хука | слой `layer:studio-hooks`, change `remove`; допускается для хука из `base.markup.hooks` или слоёв `hooks` |

- Граница LLM-кода: ассистент не может создавать/менять `overrides` или патчи
  логики (`logic-*`); произвольный исполняемый TS-код из LLM-ответа не попадает
  в `project.json`/сборку через `edit`. Ручные правки logic-override доступны
  только через Studio UI/`POST /api/edit` (доверенный ввод пользователя).
- `hook-set` проверяет `point` по `MOD_HOOK_REGISTRY` и `(point, hookKind)` через
  `isAllowedModHookKind` (`replace` запрещён). `handler` должен быть одной
  JavaScript-функцией (`function`/стрелка/`export default ...`) без TS-аннотаций.
  Статический чёрный список (`import`/`require`/`eval`/`Function`/`process`/
  `globalThis`/`window`/`document`/`fetch`/таймеров/хранилищ/`constructor`) —
  только UX-подсказка и ранний отсев, а не граница безопасности.
- **Граница исполнения handler'а** — изолированный `vm`-контекст
  (`vm.createContext(Object.create(null), { codeGeneration: { strings: false,
  wasm: false } })`): внутри запрещены `eval`/`Function`/WASM-компиляция, нет
  `process`/`require`/DOM/сети; в контекст не передаются host-объекты/функции
  (только примитивная JSON-строка payload), handler вызывается как гостевая
  функция со strict `this === undefined`, строит effects в гостевом realm и
  возвращает JSON-строку эффектов (`setInputMask`/`updateEntity`/
  `setEntityStat`/`setVariable`/`setAmount`), которую host валидирует и
  применяет к runtime. Guest-контекст строится **по точке хука** так же, как
  `buildContext` в `mod-host`: `input:before` — только `setInputMask`;
  `frame:before` — `setInputMask`/`updateEntity`/`setEntityStat`/`setVariable`;
  `entity:damage:before` — только `setAmount`; `entity:damage:after` — `amount`
  без мутаций; `frame:after`/`entity:spawn`/`entity:defeated`/`phase:enter` —
  только чтение. Эффект, не поддержанный точкой payload'а, — ошибка хука (не
  no-op). `ctx.assets` в Studio headless даёт `list`/`has`/`info` по метаданным
  ассетов preview-пака (путь/kind/mediaType/bytes/sha256), а `resolve` всегда
  возвращает `null` (URL/data URL в Studio preview не строятся).
  Дополнительно суммарный размер эффектов ≤ 200000 байт,
  ≤ 256 эффектов на вызов, а каждый вызов ограничен таймаутом
  `timeoutMs` (по умолчанию 200 мс, `DEFAULT_STUDIO_HOOK_TIMEOUT_MS`):
  бесконечный цикл прерывается ошибкой `Script execution timed out` и действие
  отклоняется. `compileStudioHookHandler` возвращает `{ invoke(payloadJson) }`
  (`StudioHookSourceError` при синтаксисе/таймауте/неверном результате).
- `hook-set`/`hook-remove` проверяют разрешимость плана `resolveProjectPlan`
  (конфликт с другим слоем → действие отклоняется).
- Семантические ошибки конкретного действия (неизвестная палитра/уровень/хук,
  запрещённый `point`/`kind`/handler) дают `status: "rejected"` с `reason`, не
  прерывая обработку остальных действий.

## Подтверждение headless-прогоном (`studio-headless.ts`)

- `runStudioHeadless({ game, base, project, baseAssets, maxFrames?, verifyDeterminism? })`:
  1. `applyStudioProjectPreview` — проекция Project на копию Base Pack (ассеты не
     мутируются);
  2. `collectStudioEffectiveHooks` — действующие SDK-хуки из слоёв `hooks`
     (сортировка слоёв как в сборке) с проверкой `MOD_HOOK_REGISTRY`
     (`isSupportedModHookPoint`/`isAllowedModHookKind`) и компиляцией handler'ов в
     изолированном `vm`-контексте; ошибки компиляции/отсутствующий asset/неверный
     point или kind → отчёт `ok:false`; `createStudioHookDispatcher` компилирует
     handler'ы заново на каждый прогон (нет утечки состояния между прогонами);
  3. `createGameSlice` + `GameRuntime` с `GameHookDispatcher` из
     `createStudioHookDispatcher` (payload в хук передаётся JSON-строкой, эффекты
     применяются к runtime после валидации) и `createGameDemoScript(game)`; кадры
     ограничены `maxFrames` (по умолчанию 300, максимум 1200), остановка на
     `victory`/`gameOver`;
  4. digest — SHA-256 от канонического JSON `{ finalState: saveState(),
     frameDigests[], finalPhase, hooks{count,registered,invocations,errors} }`;
  5. по умолчанию прогон повторяется и сверяются digest/фаза/инвокации/регистрация
     (несовпадение → `deterministic:false`, `ok:false`);
  6. `ok:false` также при ошибках/предупреждениях SDK-хостов (`errors`/`warnings`),
     0 исполненных кадрах или исключении.
- Ассистент запускает baseline-прогон текущего Project (если baseline не прошёл
  — `StudioAssistantError` 409 с причиной, действия не выполняются), затем для
  каждого действия — прогон кандидата; в отчёт действия входят `before`/`after`
  (`ok`, `digest`, `framesRun`, `finalPhase`, `deterministic`, `hooks`, `error`)
  и `confirmed`. При `ok:false` действие отклоняется с причиной
  `headless confirmation failed: ...`, Project не меняется. Суммарный бюджет
  кадров на запрос — `STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET = 12000`
  (с учётом двойных прогонов); исчерпание бюджета отклоняет оставшиеся действия
  с причиной `headless confirmation budget exceeded`.
- Невалидный `handler`/эффекты (попытка выйти к host-объектам, `eval`/
  `Function`/`import`/`WebAssembly`, зависание, вызов метода чужой точки)
  становится ошибкой SDK-хука в отчёте и отклоняется. Недетерминизм, влияющий
  на состояние/эффекты (например, `Math.random()` в `setVariable`), ловится
  сверкой digest двух прогонов; если случайное значение не влияет на
  состояние/эффекты, handler не отклоняется.
- Бюджет кадров жёсткий: перед каждым действием остаток делится на два прогона,
  и `maxFrames` кандидата ограничивается `floor(остаток / 2)`; суммарно
  исполняется не более `STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET = 12000` кадров.
- Для `edit` изменения только визуальных данных (палитра/спрайт/уровень/трек)
  digest `GameRuntime` может не измениться — подтверждением является успешный
  детерминированный прогон и валидность preview-пака, а не обязательное отличие
  digest.

## HTTP API

`services/studio/src/studio-routes.ts` → `handleStudioRequest(..., { assistantModel })`.

| Метод | Путь | Ответ |
| --- | --- | --- |
| `GET`/`HEAD` | `/studio/<game>/api/assistant` | `{ ok, available, scope, maxActions, maxPromptChars, maxHeadlessFrames, hookPoints }` |
| `POST` | `/studio/<game>/api/assistant` | тело `{ prompt, apply?, maxFrames? }`; `{ ok, message, applied, dryRun, accepted, rejected, actions[], headless{baseline,final}, projectContentHash, revision, state }` |

- POST требует `Content-Type: application/json`, тело ≤ 64 КиБ; `Origin`, если
  он присутствует, должен совпадать с `Host` (как у `/api/edit`/`/api/rebase`;
  запросы без `Origin`, например curl, не блокируются — это защита браузерного
  cross-origin, а не аутентификация локального сервера); `apply` — только
  boolean (иначе 400); `maxFrames` — целое 1..1200.
- `apply` по умолчанию `true`: при наличии принятых действий перед
  `saveStudioProject` проект перечитывается с диска и сверяется `contentHash` с
  исходным; при конкурентном изменении/повреждении — 409 без перезаписи.
  `apply:false` — dry-run, `project.json` не меняется (ответ возвращает
  `accepted`/`rejected`/`headless`, но не Project).
- Коды: 400 — пустой/длинный prompt, неверный `apply`/`maxFrames`; 403 —
  cross-origin `Origin`; 405 — метод; 409 — невалидный/несовместимый с Base
  Pack проект (нужен rebase), не прошедший baseline headless или конкурентное
  изменение `project.json`; 413 — большое тело; 415 — не JSON; 422 — невалидный
  ответ модели; 502 — ошибка провайдера; 503 — модель не настроена.

## Studio UI

`studio-render.ts` добавляет панель `#panel-assistant`
(`form[data-assistant-form]`, textarea `name="prompt"`, `data-assistant-result`),
`data-studio-root` получает `data-assistant-url`. `studio-client-source.ts`
перехватывает отправку формы, POST-ит `{ prompt, apply:true }`, выводит `message`,
статусы действий (`accepted`/`rejected` + причина) и итог headless-прогона
(digest/кадры/ok/сохранение) через DOM `textContent` (без `innerHTML`), при
успехе применяет новый `revision` (hot reload предпросмотров). CSP остаётся
`script-src 'self'`, inline-JS и `eval` не добавляются.

## Ограничения

- Подтверждение — детерминированный demo-прогон `GameRuntime` (remake-слой) с
  SDK-хуками; точное ядро `native`/`exact-core` и звук в этом прогоне не
  исполняются (`core`-ассеты в Studio preview не загружаются).
- Handler'ы ассистента ограничены JS-функциями без TS-аннотаций; безопасность
  обеспечивают изолированный `vm`-контекст с отключённой генерацией кода,
  передача только примитивной JSON-строки и валидация эффектов на host, а
  таймаут 200 мс на вызов/бюджет 12000 кадров ограничивают зависание. Прогон
  синхронный (в event loop Studio-сервера, без `worker_threads`), поэтому на
  время запроса сервер не обслуживает другие запросы; это локальный
  dev-инструмент, не публичный сервис.
- `applyStudioEdit`/слой `layer:studio-hooks` при правке существующего слоя
  обновляют `provenance` слоя на `source: "llm", tool: "studio-assistant"`.
- Метаданные `core`-ассетов (`kind: "core"`, включая путь образа ROM) в контекст
  LLM не включаются (`base.assets.filter(asset => asset.kind !== "core")`).
- Model-контекст обрезается лимитами (200 элементов на списки Base Pack,
  markup и Project-слоёв; 64 поля/кадра), поэтому для очень больших паков часть
  сущностей/функций/слоёв может не попасть в контекст; ассистент должен
  опираться на ID из контекста.
- `apply:false` не создаёт `project.json`; при `apply:true` с 0 принятых
  действий файл также не создаётся/не меняется.
- `maxFrames` по умолчанию 300; полный demo-скрипт Dune (~307 кадров) может
  остановиться раньше на `victory`/`gameOver` (в отчёте `framesRun`/`stoppedEarly`).
