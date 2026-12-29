# AGENTS.md — контекст для AI-агентов

Проект: ai-gen-reverser — оркестр AI-агентов и детерминированных инструментов для реверс-инжиниринга ROM Sega Genesis (.gen) и сборки браузерных ремейков.
Стек: Node.js ≥ 22 + TypeScript (ESM, NodeNext), npm workspaces, vitest, Vite (статическая сборка), zod, Docker, radare2. Прогресс — по [ROADMAP.md](ROADMAP.md).

## Карта документации

Полная карта — [docs/README.md](docs/README.md). Коротко:

- `docs/architecture.md` — границы сервисов, контракты Base Pack/Project/SDK, инварианты безопасности.
- `knowledge/README.md` — единственный индекс тематических доков (технические форматы, подсистемы, ограничения — канон).
- `docs/cli.md` — справочник CLI, **генерируется** из `src/cli-commands.ts` (`npm run docs:cli`, проверка `npm run docs:check`), руками не править.
- `ROADMAP.md` — статусы/план этапов; `docs/history.md` — архив подробностей «Реализовано» (исторические формулировки, не канон текущих форматов).
- `docs/process/` — логи ревью/аудита/безопасности (`review-*.md`, `audit-*.md`, `security-*.md`); `docs/tech-debt.md` — единственный реестр отложенного долга.
- `README.md` — только пользовательское: обзор, быстрый старт, разработка, правовые ограничения.
- `.opencode/agents/{reviewer,auditor,security}.md` — агенты процесса (read-only).

## Команды

- Гейты: `npm test` (vitest; r2/dune/oracle-сьюты скипаются без r2/ROM/оракула, браузерный E2E исключён), `npm run typecheck`, `npm run build`, `npm run check:boundaries` (только `tests/boundaries.test.ts`), `npm run docs:check`.
- E2E — отдельный гейт: `npm run test:e2e` (Playwright Chromium в gitignored `workspace/browsers/`, `npm run e2e:install`; без браузера `skipIf`; dev-only MCP `browser-verify` в `opencode.json` — `scripts/mcp-browser.mjs`). Подробности — `knowledge/browser-testing.md`.
- `npm run docs:cli` — перегенерировать `docs/cli.md` (после `npm run build`).
- Docker/интеграция с r2 и реальным ROM: `docker-compose run --rm --entrypoint npm ai-reverser test`; после изменения кода нужен `docker-compose build` (`docker-compose run` существующий образ не пересобирает).
- CLI: `node dist/index.js <command>` (в Docker: `docker-compose run --rm ai-reverser <command>`); справка `help`/`help --advanced`, полный синтаксис и опции — `docs/cli.md`. Новая команда = ветка в `src/index.ts` + запись в `KNOWN_COMMANDS` и `CLI_COMMANDS` в `src/cli-commands.ts`, затем `npm run docs:cli`.
- Пользовательские команды/сценарии и dev-скрипты (`extract-all`, `build-remake`, `web`, `play`, `process-all`, `quality-passport`, `game-budgets`, `migrate-contracts`, `legal-contour`, `build:web`, `e2e:install` и др.) — `README.md`, `docs/cli.md`; здесь не дублируются.

## Конвенции (нарушать нельзя)

- Относительные импорты только с `.js`: `"../types/index.js"` (NodeNext); между пакетами — только `@ai-gen-reverser/<pkg>/<file>.js`
- Внешние процессы — только `execFile` с argv, никогда `exec` со строкой
- Инструменты проекта (`services/extractor/src/tools`) и CLI работают только внутри `workspace/`: входные ROM/файлы — из `workspace/`, выходные — в `workspace/extracted/` (кэш трасс — в `workspace/traces/`) через path-guard + realpath/symlink-проверки (инвариант рантайма; в правке `src/tests` он не ограничивает)
- Канонизация путей (symlink/junction и Windows 8.3 short names): использовать `resolveRealPath` (async `fs.promises.realpath`) или `fs.realpathSync.native`, но не голый `fs.realpathSync` — на Windows он не раскрывает короткие имена (`RUNNER~1` ≠ `runneradmin`), и сравнения/`isInside` с путями от async-`realpath` молча разваливаются (в т.ч. symlink/junction-защита от перезаписи); в одной проверке не смешивать разные способы канонизации
- `r2` — только для файлов `workspace/` (command-policy)
- ROM-файлы не коммитим (`workspace/roms/` в `.gitignore`); тесты — на фикстуре `tests/helpers/fixture-rom.ts`
- Извлечённые данные не коммитим (`workspace/extracted/` в `.gitignore`) — производные лицензированного ROM
- Байты реальных ассетов не коммитим: golden-векторы в `tests/helpers/compression-golden.ts` — только метаданные (длины/SHA-256); локальные файлы — в `workspace/roms/sonic/golden/` или `SONIC_GOLDEN_PATH`, без них golden-тесты скипаются
- Headless-оракул (Genesis Plus GX, некоммерческая лицензия) — внешний dev-инструмент Extractor: пакет `romdev-core-gpgx` **не** входит в `package.json`/`package-lock.json`/`Dockerfile`/продукт/Remake Pack/Base Pack/браузерную сборку; ставится в gitignored `workspace/oracle/` (`npm run oracle:install`) или через `ORACLE_PACKAGE_PATH`; импортируется динамически только из `services/extractor/src/oracle/`; пин версии/хешей/лицензии — `services/extractor/src/oracle/oracle-spec.ts`; границы закреплены `tests/boundaries.test.ts`
- Числа/адреса/отчёты — детерминированный рендер, не LLM; ответы LLM валидируются zod; `responseFormat` (structured outputs) не комбинируется с непустым `tools`
- По выполнению задачи комитить запрещено, если были правки в (агентах, package.json)

### Где что документировать (один факт — одно место)

Правила и канон — в [docs/README.md](docs/README.md). Кратко: техдетали — `knowledge/*.md` (+ строка в `knowledge/README.md` для нового файла), контракты/границы — `docs/architecture.md`, команды — `src/cli-commands.ts` → `docs/cli.md`, статусы — `ROADMAP.md`, подробности закрытых шагов — `docs/history.md` (архив), пользовательское — `README.md`, агентское — `AGENTS.md`, долг — `docs/tech-debt.md` (отчёт `docs/process/*.md` — история проверки, не место хранения долга). Не дублировать факт в соседнем документе — ссылаться на канон.

## Процесс

- Этап ROADMAP закрывается только зелёными `npm test` + `npm run typecheck` + `npm run build` (и `npm run docs:check` при изменении CLI-команд/опций).
- Перед работой сверяться с последним коммитом main.
- Коммиты: `"step N: описание"` (инфра — `"chore: описание"`).
- Брать в работу не весь этап, а конкретный шаг.
- **Непрерывность:** если шаг выполнен, обязательный процесс (reviewer → auditor → security, P0/P1/P2) закрыт и коммит сделан — не останавливаться и не ждать подтверждения пользователя, а сразу приступать к следующему шагу ROADMAP **в новой сессии** (контекст прошлой сессии не наследуется: в стартовом промпте явно указать номер следующего шага по ROADMAP и напомнить следовать `AGENTS.md`). Запуск новой сессии в OpenCode: в TUI — `/new` или `Ctrl+X` → `N`; из CLI — `opencode run "..."`; из текущей сессии — `tools.opencode.session.create` (Code Mode; `directory` — корень репозитория, `prompt` — задача шага). Исключения: коммит запрещён (правки в агентах/`package.json`), `BLOCKED`/исчерпаны итерации ревью или остались нерешённые P0/P1.
- **Общие правила субагентов процесса** (`reviewer`/`auditor`/`security`): read-only; на входе — номер шага ROADMAP и диапазон ревизий (обычно `<base>..HEAD` или рабочее дерево); читают `AGENTS.md`, `docs/architecture.md`, изменённые файлы целиком и только релевантные `knowledge/*.md` (полный обход репозитория — только у auditor на аудите этапа/периодическом аудите, не на каждом шаге); общий протокол и формат гейт-таблицы описаны здесь и в агентах не повторяются.
- **Гейты на ревизию (без повторных полных прогонов):** main-агент прогоняет `npm test` + `npm run typecheck` + `npm run build` перед вызовом ревьюера. Полный набор гейтов независимо перепроверяет только `reviewer` и фиксирует результаты в таблице ответа. `auditor` и `security` полный набор не перезапускают: опираются на таблицу ревьюера и делают только точечные проверки по своей зоне (auditor — границы/целевые тесты, security — `npm audit --omit=dev` только при изменении зависимостей/лока и негативные проверки по найденным векторам). Если таблицы ревьюера нет (агент вызван отдельно), он отмечает это в отчёте и запускает только необходимый минимум для своей зоны.
- **Обязательный процесс после выполнения шага (нельзя пропускать ни один пункт):**
  1. Вызвать `reviewer` (`.opencode/agents/reviewer.md`) с номером шага и диапазоном ревизий. При `CHANGES REQUESTED` — исправить P0/P1 и перезапустить ревью (не более 3 итераций); при `BLOCKED` или исчерпании итераций — остановиться, перечислить оставшиеся замечания и ждать решения пользователя.
  2. **ВСЕГДА, даже при `APPROVE` ревьюера, вызвать `auditor`** (`.opencode/agents/auditor.md`) для аудита границ/архитектуры/тестов/юридических инвариантов этого шага с тем же диапазоном ревизий. Аудитор — не опциональный: шаг не завершён, пока нет его отчёта `docs/process/audit-opencode-{timestamp}.md`.
  3. **ВСЕГДА, после аудитора, вызвать `security`** (`.opencode/agents/security.md`) для проверки кода шага на уязвимости/дыры (path traversal, command injection, symlink-обходы, XSS/CSP, инъекции в сборку/хуки/vm, недоверенный вывод LLM, DoS, утечки секретов и путей) с тем же диапазоном ревизий. Отчёт — `docs/process/security-opencode-{timestamp}.md`.
  4. Устранить P0/P1 из трёх отчётов. **P2 не игнорировать:** тривиальный P2 в затронутых шагом файлах (опечатка/неверная фраза в доке, недостающий тест на границу, `.strict()`, мелочь в новой строке) закрыть сразу; остальные P2 перенести в `docs/tech-debt.md` (ID, файл:строка, суть, тип, `источник`-отчёт; дубликаты слить, уже закрытые/повторные не заводить). P2-триаж — один проход main-агента. После правок перезапустить затронутые гейты; `reviewer` перепроверяет при существенных правках кода/тестов/доков, `security` вызывается повторно только если правились замечания безопасности. Перед финальным отчётом убедиться, что каждый P2 из отчётов шага либо исправлен, либо есть в реестре; в финальном отчёте перечислить пользователю исправленное и вынесенное в реестр со ссылками на отчёты auditor/security.
- **Сверка с реестром долга:** перед началом шага просмотреть `docs/tech-debt.md` на записи, затрагивающие файлы шага (правило «мальчика-скаута»: попутно закрыть или обновить статус/комментарий), и перед закрытием этапа пройтись по реестру — закрыть то, что закрылось, либо явно перенести остаток в следующий этап; «забыть» запись в реестре нельзя (статус `open` живёт, пока не исправлен или не помечен `wontfix` с причиной).
- **Границы отчётов:** все три субагента read-only (код правит только main-агент); `reviewer` возвращает вердикт в основную сессию и файлы не создаёт; `auditor` пишет единственный файл `docs/process/audit-opencode-{timestamp}.md`; `security` — единственный файл `docs/process/security-opencode-{timestamp}.md`. Забыть аудитора после `APPROVE` ревьюера или security после аудитора — грубое нарушение процесса.

## Монорепозиторий и границы

- npm workspaces: `packages/{contracts,runtime,sdk}`, `services/{extractor,studio,builder}`; корневой `src/index.ts` — CLI-композиция (может импортировать всё).
- Граф импортов: `contracts ← runtime ← sdk`; `extractor → {contracts, runtime}`; `studio → {contracts, runtime, sdk}`; `builder → {contracts, runtime, sdk, studio}`. Обратные импорты запрещены. `contracts` — браузерно-безопасные zod-схемы (Node-зона только `contracts/src/node/path-guard.ts`), `runtime`/`sdk` — без Node-builtins, `extractor`/`studio`/`builder` — Node-сервисы.
- Владение: ROM/r2/LLM/эмулятор/оракул — только Extractor; адаптеры/`Project`/Studio — Studio; Runtime — общий движок без ROM-полей и без M68k-эмулятора/декодера (владеет VDP/звуковым железом/HLE/точной копией готового `exact-core`); Builder зависит от Studio. Полная карта владения и модулей — `docs/architecture.md` (раздел «Монорепозиторий и границы»).
- Сборка: project references (`tsc -b tsconfig.json`), подпути `"./*.js"` → `dist`; тесты импортируют пакеты по именам. Границы закреплены `tests/boundaries.test.ts` (`npm run check:boundaries`).

## Карта кода

Точная таблица пакетов/модулей — `docs/architecture.md`, форматы — `knowledge/README.md`; ниже только точки входа.

- `packages/contracts/src` — схемы/типы: `types.ts`, `remake-pack.ts`, `base-pack.ts`, `project.ts`, `project-export.ts`, `project-patches.ts`, `mods.ts`, `content-hash.ts`, `exact-core.ts`, `vdp-state.ts`, `remake-save-state.ts`, контракты `{lifted-program,subsystem-migration,generated-rules,semantic-coverage,process-queue,quality-passport,game-budgets,contract-versions,contract-migrations,legal-contour}.ts`, `node/path-guard.ts`.
- `packages/runtime/src` — `core/*` (VDP, звук/AudioWorklet/HLE Z80, HLE Genesis, Z80, точная копия `native-core-{wasm,session}`, регионы/контроллер/SRAM/снимки) и `remake/*` (`main`, `GameRuntime`, рендеры, ввод, звук, хуки, headless).
- `packages/sdk/src/mod-host.ts` — `createModHost`/`RemakeModHost`.
- `services/extractor/src` — `core/*` (извлечение, эмулятор, M68k IR/линковка/AOT, авторазбор, `ir-lift*`, `subsystem-migration`, `generated-rules`, `semantic-coverage`, `process-queue`, `quality-passport*`, `game-budgets`, `contract-migrations`, `legal-contour`), `oracle/*` (dev-only), `tools/*`, `agents/*`.
- `services/studio/src` — `server.ts`/`http.ts`, `pages.ts`, `types.ts`, `project-session.ts`, `project-rebase.ts`, `validation.ts`, `studio-*.ts`, `games/{index,generic}.ts`, `png.ts`.
- `services/builder/src` — `remake-export.ts`, `remake-assemble.ts`, `remake-build.ts`, `remake-mods-bundle.ts`, `project-export.ts`.
- `src/index.ts` — CLI-роутер; `src/cli-commands.ts` — метаданные/help/`docs/cli.md`; `scripts/*` — сборка, генераторы и dev-загрузчики; `tests/*` — vitest + `tests/helpers/*`.

## Ключевые инварианты и ловушки

- **Base Pack / Project / сборка:** канон — `docs/architecture.md`; `BasePack` неизменяема, `Project` ссылается на стабильные ID и `base.contentHash`, порядок слоёв фиксирован (`assets → data → bindings → hooks → overrides → patches → new`), переизвлечение перебазирует дефолтный `project.json`, явный несовместимый проект — ошибка. Точное ядро (`exact-core` v1) и его файлы — base-only ассеты `assets/core/…` (`kind: "core"`) локально в `workspace/extracted/` (не в git, не в `RemakePack`); `core.functions` ↔ `markup.functions` — карта реализаций диспетчера (`native`/`open`/`override`). Подробности — `knowledge/exact-core-base-pack.md`, `knowledge/native-scenes.md`.
- **Правовой контур:** ROM и производные (`workspace/extracted/**`, `remake/base`, `core`, `program.linked.rom`, `project-export.json`) — только локально; `build.json.legal` определяет publishable web-сборку (`remake-project` без ROM-образа/точного ядра/native-сцен или `own-rom-build` с явной `ownRomAttestation`), иначе сборка `local-only`. `build-remake --publish`/`--own-rom`, Studio `POST /api/publish` (`mode`, по умолчанию `remake-project`) и CLI `legal-contour` закрепляют контур. Подробности — `knowledge/legal-contour.md`.
- **SDK/хуки:** точки только из `MOD_HOOK_REGISTRY` (`replace` запрещён), `pack.mods.hooks` компилируются в виртуальные TS-модули без `eval` (CSP `script-src 'self'`); код хука — доверенный код проекта, исполняется с правами страницы; мутации движка — только через `GameHookPayloads`. Подробности — `docs/architecture.md`.
- **Эмулятор/точная копия:** `exceptionMode: "halt"` по умолчанию (остановка на TRAP/ILLEGAL/DIV0), `"vector"` — полный MC68000 с исключениями/прерываниями; такты `M68kState`/эмулятора приближённые, звук sample-based. Браузерный Runtime не содержит M68k-эмулятора/декодера и исполняет готовый WASM-артефакт `exact-core` в `NativeCoreSession` без динамического fallback; `M68kState`/`HleZ80` fallback остаются в Extractor. Подробности — `knowledge/emulator.md`, `knowledge/native-scenes.md`.
- **Оракул/трассы/кэш:** оракул и его пакет — только dev в `services/extractor/src/oracle/` и `workspace/oracle/`; кэш эталонных трасс — только в `workspace/traces/`; отчёты — в `workspace/extracted/`; отсутствие оракула в тестах даёт `skipIf`, в CLI — код 1 (кроме диагностических расхождений `diff-bench`/`vdp-golden` — код 0). Подробности — `knowledge/oracle.md`.
- **Входные/выходные пути:** `--input`/`--manifest`/`--trace`/`--rom` — только внутри `workspace/`; `output-path`/`--output`/`--artifacts` — только внутри `workspace/extracted/`; `--cache-dir` — только внутри `workspace/traces/` (относительный путь допустим от корня workspace или от cwd, если попадает в `workspace/traces/`).
- **Тесты и golden:** синтетика — в CI; `skipIf` — для реального Dune, r2, оракула, golden Sonic и стандартного набора MC68000; байты ассетов/ROM не коммитятся. `tests/global-setup.ts` делает общий `tsc -b`; новый тест пакетных модулей импортирует `@ai-gen-reverser/<pkg>/<file>.js` и попадает в `tests/tsconfig.json`.
- **CLI-документация:** после изменения команд/опций/умолчаний обнови `src/cli-commands.ts` и прогони `npm run docs:cli`; `npm run docs:check` проверяет актуальность `docs/cli.md`.
- **Новые знания:** новый тематический документ в `knowledge/` добавь в таблицу `knowledge/README.md` (вся папка индексируется RAG автоматически).
