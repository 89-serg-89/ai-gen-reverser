# AGENTS.md — контекст для AI-агентов

Проект: ai-gen-reverser — оркестр AI-агентов и детерминированных инструментов для реверс-инжиниринга ROM Sega Genesis (.gen) и сборки браузерных ремейков.
Стек: Node.js ≥ 22 + TypeScript (ESM, NodeNext), npm workspaces, vitest, Vite (статическая сборка), zod, Docker, radare2. Прогресс — по [ROADMAP.md](ROADMAP.md).

## Карта документации

| Где | Что там |
| --- | --- |
| `README.md` | Только для пользователя: обзор, философия, быстрый старт, «как это работает», разработка, правовые ограничения |
| `docs/architecture.md` | Монорепозиторий и границы, Base Pack v2, Project/слои, сборка «Base + Project», SDK v0 и хуки, dev-only оракул |
| `docs/cli.md` | Полный справочник CLI. **Генерируется** из `src/cli-commands.ts` (`npm run docs:cli`, проверка `npm run docs:check`), руками не править |
| `knowledge/README.md` | Индекс тематических доков (`knowledge/*.md`): форматы, подсистемы, ограничения — канон для техдеталей |
| `ROADMAP.md` | Статусы этапов и планы (11–16); подробные записи «Реализовано» — в `docs/history.md` (архив) |
| `docs/process/` | Логи ревью/аудита (`review-*.md`, `audit-*.md`), пишутся субагентами процесса |
| `.opencode/agents/{auditor,reviewer}.md` | Агенты процесса: аудит этапа и ревью шага (read-only) |

## Команды

- `npm test` — vitest (синтетическая фикстура ROM; r2/dune/oracle-сьюты скипаются без r2/ROM/оракула)
- `npm run typecheck` — tsc по исходникам `packages`/`services` + `src` + `tests` (через `paths`)
- `npm run build` — `tsc -b tsconfig.json` (packages → services → корневой CLI `dist/index.js`)
- `npm run check:boundaries` — только тест границ монорепозитория (`tests/boundaries.test.ts`)
- `npm run docs:cli` / `npm run docs:check` — сгенерировать / проверить `docs/cli.md` (после `npm run build`)
- `npm run build:web` / `npm run play` — статическая сборка `dist/web` (по умолчанию `dune`) / сборка + открытие в браузере
- Интеграция с r2 и реальным ROM: `docker-compose run --rm --entrypoint npm ai-reverser test`
- После изменения кода нужен `docker-compose build`: `docker-compose run` не пересобирает существующий образ
- CLI: `node dist/index.js <command>` (в Docker: `docker-compose run --rm ai-reverser <command>`)
  - Справка: `node dist/index.js help` (основные), `node dist/index.js help --advanced` (все), подробно — `docs/cli.md`
  - Основной маршрут: `extract-all <rom>` → `build-remake [game] [--project <path>] [--serve]` → `web [port] [host]`; напрямую — `play [game] [--no-open]`
  - Извлечение: `inspect`, `extract-graphics`, `extract-palette`, `extract-sprites`, `extract-levels`, `extract-sounds`, `extract-midi`, `extract-music`, `extract-audio`, `analyze-function`, `analyze-logic`, `analyze-gameplay`, `extract-data-table`, `full-reverse`, `remake`/`export-remake-pack`
  - Эмулятор/трассы: `emulate`, `render-vdp`, `render-audio`, `hardware-trace`, `diff-bench`; авторазбор: `code-map`, `data-map`, `sound-map`, `autoconfig`, `corpus-metrics`, `extract-vdp-assets`; AOT ядра: `recompile [--link [--run <frames>] [--region ntsc|pal] [--vector] [--no-fallback]]`; dev-only оракул: `oracle [--status]`, `equivalence`, `corpus`, `vdp-golden`; прочее: `search-knowledge`
  - Описания команд для help/docs живут в `src/cli-commands.ts`; новая команда = ветка в `src/index.ts` + запись в `KNOWN_COMMANDS` и `CLI_COMMANDS`, затем `npm run docs:cli`

## Конвенции (нарушать нельзя)

- Относительные импорты только с `.js`: `"../types/index.js"` (NodeNext); между пакетами — только `@ai-gen-reverser/<pkg>/<file>.js`
- Внешние процессы — только `execFile` с argv, никогда `exec` со строкой
- Инструменты проекта (`services/extractor/src/tools`) и CLI работают только внутри `workspace/`: входные ROM/файлы — из `workspace/`, выходные — в `workspace/extracted/` (кэш трасс — в `workspace/traces/`) через path-guard + realpath/symlink-проверки (инвариант рантайма; в правке `src/tests` он не ограничивает)
- `r2` — только для файлов `workspace/` (command-policy)
- ROM-файлы не коммитим (`workspace/roms/` в `.gitignore`); тесты — на фикстуре `tests/helpers/fixture-rom.ts`
- Извлечённые данные не коммитим (`workspace/extracted/` в `.gitignore`) — производные лицензированного ROM
- Байты реальных ассетов не коммитим: golden-векторы в `tests/helpers/compression-golden.ts` — только метаданные (длины/SHA-256); локальные файлы — в `workspace/roms/sonic/golden/` или `SONIC_GOLDEN_PATH`, без них golden-тесты скипаются
- Headless-оракул (Genesis Plus GX, некоммерческая лицензия) — внешний dev-инструмент Extractor: пакет `romdev-core-gpgx` **не** входит в `package.json`/`package-lock.json`/`Dockerfile`/продукт/Remake Pack/Base Pack/браузерную сборку; ставится в gitignored `workspace/oracle/` (`npm run oracle:install`) или через `ORACLE_PACKAGE_PATH`; импортируется динамически только из `services/extractor/src/oracle/`; пин версии/хешей/лицензии — `services/extractor/src/oracle/oracle-spec.ts`; границы закреплены `tests/boundaries.test.ts`
- Числа/адреса/отчёты — детерминированный рендер, не LLM; ответы LLM валидируются zod; `responseFormat` (structured outputs) не комбинируется с непустым `tools`
- По выполнению задачи комитить запрещено

### Где что документировать (один факт — одно место)

- Технические форматы, поля схем, ограничения подсистем — в `knowledge/*.md` (+ строка в `knowledge/README.md` для нового файла)
- Архитектурные контракты и границы сервисов — в `docs/architecture.md`
- Статус/план этапов — в `ROADMAP.md`; подробности закрытого шага — в `docs/history.md`
- Команды и смысл новых CLI-команд — в `src/cli-commands.ts` → `docs/cli.md` (генерируется)
- `README.md` — только если изменилось пользовательское поведение/быстрый старт/список возможностей; не дублировать в нём внутренние детали
- `AGENTS.md` — только команды, конвенции, процесс и короткая карта кода; не помещать сюда описания этапов

## Процесс

- Этап ROADMAP закрывается только зелёными `npm test` + `npm run typecheck` + `npm run build`
- Перед работой сверяться с последним коммитом main
- Коммиты: `"step N: описание"` (инфра — `"chore: описание"`)
- Брать в работу не весь этап, а конкретный шаг
- После выполнения шага и зелёных гейтов main-агент обязан вызвать субагента `reviewer` (`.opencode/agents/reviewer.md`) с номером шага ROADMAP и диапазоном ревизий (обычно `<base>..HEAD` или рабочее дерево): при `CHANGES REQUESTED` — исправить P0/P1 и перезапустить ревью (не более 3 итераций), при `APPROVE` — финальный отчёт, при `BLOCKED` или исчерпании итераций — остановиться, перечислить оставшиеся замечания и ждать решения пользователя
- Границы этапа дополнительно проверяет субагент `auditor` (`.opencode/agents/auditor.md`); оба субагента read-only (код правит только main-агент), аудитор пишет отчёт в `docs/process/audit-opencode-{timestamp}.md`, ревьюер возвращает вердикт в основную сессию

## Монорепозиторий и границы

- npm workspaces (`packages/*`, `services/*`): `packages/contracts` (`@ai-gen-reverser/contracts`), `packages/runtime` (`@ai-gen-reverser/runtime`), `packages/sdk` (`@ai-gen-reverser/sdk`), `services/extractor` (`@ai-gen-reverser/extractor`), `services/studio` (`@ai-gen-reverser/studio`), `services/builder` (`@ai-gen-reverser/builder`). Корневой `src/index.ts` — CLI-композиция, может импортировать всё.
- Граф зависимостей: `contracts ← runtime ← sdk`; `extractor → {contracts, runtime}`; `studio → {contracts, runtime, sdk}`; `builder → {contracts, runtime, sdk, studio}`. Запрещены обратные импорты (`extractor → studio/builder`, `studio → extractor`, `runtime → extractor/studio/builder/sdk`).
- `contracts` — браузерно-безопасные zod-схемы/типы; единственная Node-зона — `contracts/src/node/path-guard.ts` (подпуть `@ai-gen-reverser/contracts/node/path-guard.js`). `runtime` и `sdk` без Node-builtins; `extractor`/`studio`/`builder` — Node-сервисы.
- Владение: ROM/r2/LLM/эмулятор/логика-модель/оракул — только Extractor; игровые адаптеры, `StudioProjectSession`, регрессии/аудит — Studio; Runtime — общий движок без адаптеров игр (внедряются на сборке через `virtual:remake-game`), без M68k-логики (`getLogicState()` → `null`) и без ROM-полей, владеет VDP-железом/рендерером (`core/vdp.ts`) и звуковым железом/AudioWorklet/HLE Z80 (`core/genesis-audio-core.ts`, `core/genesis-audio-hardware.ts`, `core/audio-worklet.ts`, `core/sound-driver-hle.ts`); `builder` зависит от `studio`; `packages/contracts/src/remake-pack.ts` не содержит ROM-полей.
- Сборка: project references (`tsc -b tsconfig.json`), экспорт подпутей `"./*.js"` → `dist/*.js` + `dist/*.d.ts`. Тесты импортируют пакеты по именам (резолвятся в `dist` после build; typecheck идёт по исходникам через `paths` в `tests/tsconfig.json`).
- `tests/boundaries.test.ts` статически проверяет граф импортов, отсутствие Node-builtins в браузерных пакетах, владение файлами (эмулятор/логика — Extractor, адаптеры/валидация/ProjectSession — Studio), отсутствие оракула в манифестах/локе и импортов вне `extractor/src/oracle/`, манифесты workspace-пакетов.

## Карта кода

- `packages/contracts/src` — `index.ts` (реэкспорт), `types.ts` (`GameConfig` и секции конфига), `remake-pack.ts` (`RemakePack` v1, `LevelAsset`, `spriteAtlasSchema`, сцены/спрайты/звук/логика/`mods`), `sound-bank.ts` (`SoundBank` v2), `gameplay.ts` (`gameplay`/`logic.data` схемы, `extractDataTable`, `GameplayAsset`), `call-graph.ts`, `full-report.ts` (`FullReverseManifest` + `renderFullReportMarkdown`), `base-pack.ts` (`BasePack` v2, `sealBasePack`, `buildBasePackFromRemakePack`, `resolveBasePackFunctionMap`), `exact-core.ts` (`exact-core` v1: манифест точного ядра, карта функций, валидация), `project.ts` (`Project`, слои, `resolveProjectPlan`, `sealProject`), `mods.ts` (`MOD_HOOK_REGISTRY`/`remakeModsSchema`), `content-hash.ts` (SHA-256 + канонический JSON), `vdp-state.ts` (`vdp-state` v1: снимок VRAM/CRAM/VSRAM/регистров/HV/DMA/флагов и валидация), `remake-save-state.ts` (`remake-save-state` v1: полное состояние `GameRuntime`, валидация/JSON round-trip), `node/path-guard.ts` (workspace/extracted/symlink-проверки)
- `packages/runtime/src/core/audio-synth.ts` — браузерно-безопасный детерминированный синтезатор (`SongSynthesizer`, `renderSongToPcm`, `encodeWavPcm16`; YM2612 4-op + SN76489 + DAC)
- `packages/runtime/src/core/genesis-audio-core.ts` + `genesis-audio-hardware.ts` — браузерное звуковое железо (12.2): самодостаточная фабрика `createGenesisAudioCore()` (YM2612, SN76489, `GenesisAudioHardware`: общий тракт, покадровый аккумулятор `frameStartSample`, захват PCM, команды по сэмплам/DAC-поток; исходник встраивается в AudioWorklet через `toString()`), типы/константы/`pcmToBase64`/`buildCapturedPcm`, реэкспорт `core/{ym2612,sn76489}.ts`
- `packages/runtime/src/core/audio-worklet.ts` — AudioWorklet-процессор (`createGenesisAudioWorkletSource`: сообщения `schedule`/`reset`/`set-capture`/`clear-capture`/`capture`/`error`, синтез и запись PCM в ворклете) и клиент `attachGenesisAudioWorklet`
- `packages/runtime/src/core/sound-driver-hle.ts` — HLE Z80-драйвер (`HleZ80SoundDriver`: `SoundBank` → регистровые команды YM2612/PSG/DAC, FM 5 голосов + DAC, PSG 3 тона + шум, loop, `scheduleFrame`/`scheduleFrames`)
- `packages/runtime/src/core/vdp.ts` — браузерный VDP Genesis (12.1): `GenesisVdp` (регистры/VRAM/CRAM/VSRAM, DMA, H/V, IRQ), растеризация кадра (`renderVdpFrame`), `applyCramPaletteCycles`, снимки `vdp-state` (`snapshotVdpState`/`createVdpFromSnapshot`/`renderVdpState`), Canvas 2D backend (`renderVdpFrameToImageData`/`drawVdp*ToCanvas`), палитровый режим `reg0 & 4`; `core/genesis-region.ts` — NTSC/PAL тайминг (`cyclesPerFrameForRegion`, 127856/152744); `core/genesis-controller.ts` — геймпад Genesis 3/6 кнопок (TH-протокол MK-1653-50, `GenesisControllerPad`, перевод маски `InputState`); `core/genesis-sram.ts` — SRAM картриджа (`detectGenesisSramConfig`, `GenesisSram`, снимки/`summary`)
- `packages/runtime/src/remake` — `main.ts` (точка входа браузерного рантайма: `virtual:remake-bundle`, `virtual:remake-game`, `virtual:remake-mods`, `?demo=1`, `__remakeDebug`), `pack-loader.ts`, `renderer.ts`, `level-renderer.ts`, `level-runtime.ts`, `sprite-runtime.ts`, `game-loop.ts`, `input.ts` (12-битная маска 3/6 кнопок, клавиатура/геймпад), `game-runtime.ts` (`GameRuntime`, фазы/сущности/физика/правила/HUD/реплеи, `saveState`/`loadState`/`reset`), `entity-renderer.ts`, `overlay.ts`, `pixel-font.ts`, `audio-runtime.ts` (`AudioEngine`, `attachBrowserAudioOutput`), `game-hooks.ts` (`GameHookDispatcher`), `game-adapter.ts` (контракт адаптера)
- `packages/sdk/src/mod-host.ts` — `createModHost`/`RemakeModHost`/`validateModHookRegistration`/`ModSdkError` (сущности/события/ассеты/хуки, автозагрузка `pack.mods.hooks`)
- `services/extractor/src/core`: `gfx.ts` (CRAM, `decodeDuneLzss*`, `decodeKosinski*`, `decodeNemesis`, `decodeEnigma`, тайлы/рендер), `levels.ts` (plane-декодеры, метатайлы, сборка `LevelAsset`), `sprites.ts` (SAT/definitions, атласы), `sound.ts` (детекция Z80-драйвера), `midi.ts` (GEMS-банки → MIDI/события), `audio-extract.ts` (GEMS patch/PSG/DAC-таблицы → `SoundBank`, WAV), `m68k.ts` (r2 → TS-конвертер, `buildM68kCodeImage`, `decodeM68kInstruction`), `m68k-emulator.ts` (полный MC68000 + VDP/звук/прерывания, `runM68kEmulator`, покадровый режим, inputFrames, snapshots, memoryTrace, `collectCodeCoverage`, `soundTrace`), `m68k-ir.ts` (MC68000 → типизированный IR `m68k-ir` v1, схема/валидация/`contentHash`, точные флаги, `decodeM68kIrInstruction`), `m68k-ts-backend.ts` (IR → читаемый TS, `emitM68kCoreTypeScript`), `m68k-wasm-backend.ts` (IR → WASM MVP + `loadM68kWasmModule`, `emitM68kCoreWasm`), `m68k-native-core.ts` (AOT `native-core` v1: IR+TS+WASM+манифест), `m68k-linked-program.ts` (линковка `m68k-linked-program` v1: функции ROM/RAM, jump-таблицы, косвенные переходы с границами, сегменты данных, RAM-код), `m68k-linked-core.ts` (AOT `linked-core` v1: linked + общее TS/WASM-ядро + манифест), `exact-core.ts` (`exact-core` v1 над `linked-core`: карта функций и ссылки на файлы для Base Pack), `hle-genesis.ts` (HLE-система Genesis: зеркала памяти, VDP/звук/контроллеры, `HleInterruptController`/`HleTimerController`, покадровая синхронизация, `GenesisHleSystem`), `m68k-hle-runtime.ts` (`runM68kHle`: исполнение TS/WASM-ядра на HLE-системе, доставка IRQ/исключений/STOP/банки стека, fallback `M68kState` с пометкой адресов/причин, снимки RAM/аудио, `vdpFrames`/`interrupts`/`exceptions`), `vdp.ts` (реэкспорт `@ai-gen-reverser/runtime/core/vdp.js`), `z80.ts`, `ym2612.ts`, `sn76489.ts` (реэкспорты моделей из `@ai-gen-reverser/runtime/core/genesis-audio-hardware.js`), `genesis-sound.ts` (Z80 RAM/банки/handshake/`soundTrace`; синтез/фильтр/захват PCM делегирует `GenesisAudioHardware`, `advanceFrame`/`scheduleAudioCommands`, `SoundTraceCollector`), `remake-logic.ts` (`RemakeMemory`/`RemakeLogicRuntime`), `logic-bridge.ts` (`GameLogicBridge`), `logic.ts` (сигнатуры функций, скан ROM), `call-graph.ts`, `structured-output.ts`, `knowledge.ts` (RAG), `llm-provider.ts`, `agent.ts`, `llm-json.ts`, `hardware-trace.ts` (`HardwareTrace` v1, коллектор), `code-map.ts`, `data-map.ts`, `sound-map.ts` (`sound-map` v1: звук из трасс/GEMS-кандидаты/MIDI+WAV), `auto-config.ts` (`autoconfig` v1: черновик конфига с evidence/confidence, diff с ручным конфигом, `analyzeRomAutoConfigDetailed`), `corpus-metrics.ts` (`corpus-metrics` v1: покрытие кода, доля разобранных данных, частые пробелы), `vdp-assets.ts`, `report-renderer.ts`, `message-bus.ts`, `shared-context.ts`, `text.ts`
- `services/extractor/src/oracle` — `oracle-spec.ts` (пин/лицензия), `oracle-input.ts`, `headless-oracle.ts` (`runOracle`), `differential-bench.ts` (`runDifferentialBench`, кэш трасс), `differential-equivalence.ts` (`runEquivalenceBench`, отчёт `m68k-equivalence` v1: скрипты/fuzz против оракула, CLI `equivalence`), `corpus.ts` (`runCorpus`, синтетика, manifest), `vdp-golden.ts` (`compareVdpFrames`/`runVdpGoldenComparison`, отчёт `vdp-golden` v1, CLI `vdp-golden`)
- `services/extractor/src/tools` — `rom-parser-tool`, `disassembler-tool`, `asset-extractor-tool`, `palette-extractor-tool`, `tile-decoder-tool`, `sprite-extractor-tool`, `level-extractor-tool`, `sound-driver-detector-tool`, `midi-converter-tool`, `logic-converter-tool`, `data-table-tool`, `emulator-state-tool`, `knowledge-search-tool`, `workspace-tool`, `git-tool`, `command-tool`, `command-policy`, `path-guard`
- `services/extractor/src/agents` — `rom-inspector-agent`, `asset-hunter-agent`, `sound-hunter-agent`, `logic-analyzer-agent`, `gameplay-analyzer-agent`, `team-lead-agent`, `full-reverse-agent`
- `services/studio/src` — `server.ts` (HTTP-сервер: `web`, маршруты `/game/<game>/`, `/view/...`, `/raw/...`, `/remake/<game>/` с отдельной CSP), `pages.ts` (серверный HTML без клиентского JS), `types.ts` (`StudioManifest` без ROM-полей), `project-session.ts` (`StudioProjectSession`, rebase), `validation.ts` (реплеи/сравнение/аудит пака), `games/{index,generic,dune/index,dune/demo}.ts` (адаптеры)
- `services/builder/src` — `remake-export.ts` (`exportRemakePack`: Base + Project, перенос `exact-core.json`/`linked-core` в `remake/base/assets/core/` как base-only), `remake-assemble.ts` (`assembleRemakePack`, base-only ассеты проверяются и не входят в `RemakePack`), `remake-build.ts` (`buildRemakeWeb`, `build.json`), `remake-mods-bundle.ts` (Vite-плагин компиляции хуков)
- `src/index.ts` — CLI-роутер, разбор аргументов, `printUsage`; `src/cli-commands.ts` — метаданные всех команд, рендер help и `docs/cli.md`; `scripts/gen-cli-doc.mjs` — генератор `docs/cli.md`; `scripts/build-web.mjs` — Vite-сборка `dist/web`; `scripts/fetch-oracle.mjs`, `scripts/fetch-m68000-vectors.mjs` — dev-загрузчики
- `tests` — vitest + `tests/helpers/` (`fixture-rom.ts`, `remake-fixture.ts`, `remake-golden.ts`, `headless-remake.ts`, `m68000-suite.ts`, `compression-golden.ts`); `knowledge/` — справочники; `workspace/` — `roms/`, `extracted/`, `games-configs/`, `traces/`, `oracle/`, `test-suites/` (gitignored, кроме конфигов)

## Ключевые инварианты и ловушки

- **Base Pack / Project / сборка:** схема и правила — `docs/architecture.md`. `BasePack` неизменяема; `Project` ссылается на стабильные ID (`<kind>:<value>`) и `base.contentHash`; порядок слоёв фиксирован (`assets → data → bindings → hooks → overrides → patches → new`); `assembleRemakePack` не удаляет ссылаемые ассеты; `build.json` содержит `base`/`project`; переизвлечение перебазирует дефолтный `project.json`, явный несовместимый проект — ошибка. Точное ядро (`exact-core` v1) и его файлы — base-only ассеты `assets/core/…` (`kind: "core"`) локально в `workspace/extracted/` (не в git, не в `RemakePack`); `core.functions` ↔ `markup.functions` — карта реализаций диспетчера (`native`/`open`/`override`).
- **SDK/хуки:** точки только из `MOD_HOOK_REGISTRY` (`replace` запрещён), `pack.mods.hooks` компилируются в виртуальные TS-модули без `eval` (CSP `script-src 'self'`); код хука — доверенный код проекта, исполняется с правами страницы; мутации движка — только через `GameHookPayloads` (`setInputMask`/`updateEntity`/`setEntityStat`/`setVariable`/`setAmount`).
- **Эмулятор:** `exceptionMode: "halt"` по умолчанию (остановка на TRAP/ILLEGAL/DIV0 для анализа функций), `"vector"` — полный MC68000 с исключениями/прерываниями; такты приближённые; звук — приближённая sample-based модель (без SSG-EG/CH3 special mode); PCM синтезируется только при `captureAudio`/`hardwareTrace`; браузерный Runtime M68k-логику не исполняет, но владеет VDP-железом/рендерером (`core/vdp.ts`; без `reg0 & 4` CRAM — 1 бит/канал, маска `0x49`) и звуковым железом/AudioWorklet/HLE Z80 (`core/genesis-audio-*`, `core/audio-worklet.ts`, `core/sound-driver-hle.ts`; HLE играет `SoundBank`, произвольный Z80-код не исполняет).
- **Оракул/трассы/кэш:** оракул и его пакет — только dev в `services/extractor/src/oracle/` и `workspace/oracle/`; кэш эталонных трасс — только в `workspace/traces/` (`oracle-trace-cache` v1); отчёты `differential-bench`/`rom-corpus`/`code-map`/`data-map`/`vdp-assets`/`vdp-golden` — в `workspace/extracted/`; ошибки/отсутствие оракула в тестах дают `skipIf`, а в CLI — код 1 (кроме диагностических расхождений `diff-bench`/`vdp-golden` — код 0).
- **Входные/выходные пути:** `--input`/`--manifest`/`--trace`/`--rom` — только внутри `workspace/`; `output-path`/`--output`/`--artifacts` — только внутри `workspace/extracted/`; `--cache-dir` — только внутри `workspace/traces/` (относительный путь допустим от корня workspace или от cwd, если попадает в `workspace/traces/`).
- **Тесты и golden:** синтетика — в CI; `skipIf` — для реального Dune, r2, оракула, golden Sonic и стандартного набора MC68000; байты ассетов/ROM не коммитятся. `tests/global-setup.ts` делает общий `tsc -b`; новый тест пакетных модулей импортирует `@ai-gen-reverser/<pkg>/<file>.js` и корректно попадает в `tests/tsconfig.json` (он включает `src`, `packages`, `services`, `tests`).
- **CLI-документация:** после изменения команд/опций/умолчаний обнови `src/cli-commands.ts` и прогони `npm run docs:cli`; `npm run docs:check` проверяет актуальность `docs/cli.md`.
- **Новые знания:** новый тематический документ в `knowledge/` добавь в таблицу `knowledge/README.md` (вся папка индексируется RAG автоматически).

## Указатель по темам

| Тема | `knowledge/` | Ключевые модули |
| --- | --- | --- |
| Память Genesis, 68000 | `genesis-memory-map.md`, `m68k-instructions.md` | `core/m68k-emulator.ts` |
| Сжатие графики | `compression-algorithms.md` | `core/gfx.ts`, `tools/tile-decoder-tool.ts` |
| VDP, спрайты, уровни | `vdp-registers.md`, `vdp-renderer.md` | `runtime/src/core/vdp.ts`, `core/{sprites,levels}.ts`, `runtime/remake/{level-renderer,sprite-runtime}.ts` |
| Звук | `sound-drivers.md`, `audio-hardware.md` | `core/{sound,midi,audio-extract,z80,genesis-sound}.ts`, `runtime/core/{audio-synth,genesis-audio-core,genesis-audio-hardware,audio-worklet,sound-driver-hle}.ts`, `runtime/remake/audio-runtime.ts` |
| Логика M68k | `m68k-to-ts.md`, `logic-patterns.md` | `core/{m68k,logic,call-graph,remake-logic,logic-bridge}.ts` |
| Эмулятор | `emulator.md` | `core/{m68k-emulator,z80,ym2612,sn76489,genesis-sound}.ts`, `runtime/src/core/{vdp,genesis-audio-hardware}.ts`, `tools/emulator-state-tool.ts` |
| Ремейк и рантайм | `browser-remake.md` | `contracts/src/{remake-pack,base-pack,project,mods,sound-bank,gameplay}.ts`, `runtime/src/remake/*`, `studio/src/*`, `builder/src/*` |
| Оракул и трассы | `oracle.md`, `hardware-trace.md`, `differential-bench.md`, `m68k-equivalence.md`, `corpus.md`, `vdp-renderer.md` | `core/hardware-trace.ts`, `oracle/*`, `runtime/src/core/vdp.ts` |
| AOT / точное ядро M68k | `m68k-ir.md`, `m68k-linked-program.md`, `hle-genesis.md`, `m68k-equivalence.md` | `core/{m68k-ir,m68k-ts-backend,m68k-wasm-backend,m68k-native-core,m68k-linked-program,m68k-linked-core,hle-genesis,m68k-hle-runtime}.ts` |
| Авторазбор без конфига | `code-map.md`, `vdp-assets.md`, `data-map.md`, `sound-map.md`, `autoconfig.md`, `corpus-metrics.md` | `core/{code-map,vdp-assets,data-map,sound-map,auto-config,corpus-metrics}.ts`, `genesis-sound.ts` |
| Ввод/регионы/сейвы | `input-regions-saves.md` | `runtime/core/{genesis-controller,genesis-region,genesis-sram}.ts`, `runtime/remake/{input,game-runtime}.ts`, `contracts/remake-save-state.ts`, `core/{hle-genesis,m68k-emulator}.ts` |
