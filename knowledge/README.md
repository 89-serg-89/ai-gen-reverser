# База знаний `knowledge/`

Тематическая документация по железу Sega Genesis, форматам и подсистемам проекта. Канон технических деталей, форматов и ограничений. Используется людьми и RAG-поиском агентов (`search_knowledge`, CLI `search-knowledge`): индексируются все `.md`-файлы каталога.

| Файл | О чём |
| --- | --- |
| [genesis-memory-map.md](genesis-memory-map.md) | Карта памяти Sega Genesis: адресное пространство 68k, VDP, звук, контроллеры |
| [m68k-instructions.md](m68k-instructions.md) | Краткий справочник по инструкциям Motorola 68000 |
| [m68k-to-ts.md](m68k-to-ts.md) | Детерминированный перевод M68k → TypeScript: поддерживаемые инструкции и ограничения |
| [logic-patterns.md](logic-patterns.md) | Шаблоны игровой логики Genesis, сигнатуры функций, конфиг `logic.functions`, контракт `LogicAnalyzerAgent`/`TeamLeadAgent` |
| [sound-drivers.md](sound-drivers.md) | Звуковые драйверы (GEMS/SMPS/custom), Z80-образ, музыкальные банки, патчи/DAC, формат SoundBank |
| [compression-algorithms.md](compression-algorithms.md) | Декодеры Kosinski, Nemesis, Enigma: форматы потоков, golden-векторы, ограничения |
| [vdp-registers.md](vdp-registers.md) | Регистры VDP, SAT/спрайты, палитровые линии, спрайт-атлас, тайлмапы, скролл, палитровые циклы, HUD, уровни и коллизии |
| [browser-remake.md](browser-remake.md) | Remake Pack и браузерный рантайм: контракт пака, экспорт, спрайты/уровни/звук/логика/тексты, `GameRuntime`, SDK/хуки, валидация, сборка для публикации |
| [texts.md](texts.md) | Тексты и шрифт игры (16.2): конфиг `remake.texts`, манифест `texts` v1, JSON-шрифт (4bpp-глифы + палитра), извлечение из ROM/VDP, оверлеи сцен, рендер шрифтом игры и редактор текстов Studio |
| [remake-graphics.md](remake-graphics.md) | Графика и уровни (16.3): конфиг `remake.graphics`, JSON тайлсета/метатайлов, извлечение карты/палитры/спрайтов из VDP-кадра, редакторы тайла/палитры/спрайта Studio и применение правок в ремейке |
| [remake-audio.md](remake-audio.md) | Звук ремейка (16.4): конфиг `remake.audio`, треки/SFX из `sound-map` в SoundBank/MIDI, привязка к сценам/событиям, правка звука через слой `bindings` Studio |
| [game-model.md](game-model.md) | Data-driven игровая модель (17.1): общий контракт `game-model` v1 (карта/сетка, юниты/здания, ресурсы/экономика, цели, победа/поражение, спавн/волны, кооперация сцен), детерминированная оценка условий/миссии и интеграция в пак/рантайм |
| [game-model-extraction.md](game-model-extraction.md) | Извлечение игровой модели из таблиц ROM (17.2): конфиг `remake.gameModel`, INI-таблицы/каталог файлов/миссии/скрипты/тексты, `data-map` и трассы сценариев ввода, `evidence`/`confidence`, отчёт `game-model-extraction` v1 |
| [open-logic.md](open-logic.md) | Открытые функции 17.3–17.6 поверх `game-model`: поток/ввод/камера/HUD, движение/приказы, бой, экономика/постройка, ИИ и волны спавна, скрипты миссий и правила победы/поражения, контракт `open-logic` v1, сценарные `remake.openLogic` (в Base Pack), Studio-правки логики и регрессия «до/после», сверка состояния/кадров с оракулом |
| [studio-logic.md](studio-logic.md) | Правка логики в Studio (17.6): структурированные `StudioEdit` игровой модели → `patches` (unified diff) и `overrides`, применение `overrides` в preview, панель `#panel-logic`, регрессия «до/после» (`open-logic-regression` v1), Dune-сценарии первой миссии от меню до победы/поражения |
| [function-dispatch.md](function-dispatch.md) | Диспетчер функций `native/open/override` (17.5): контракт `function-dispatch` v1, политика `local-oracle`/`published-remake` (в публикуемой remake-сборке все игровые функции `open`), интеграция Builder и runtime-диспетчер |
| [emulator.md](emulator.md) | Встроенный эмулятор: M68k (полный MC68000), VDP, Z80/YM2612/SN76489/DAC, `HardwareTrace`, `soundTrace`, параметры и ограничения |
| [oracle.md](oracle.md) | Dev-only headless-эталон Genesis Plus GX: пин версии/хешей, лицензия и границы, `runOracle`, CLI `oracle` |
| [hardware-trace.md](hardware-trace.md) | Версионируемый формат `HardwareTrace` (дельты VDP/звука, ввод, снимки RAM, покрытие кода) |
| [differential-bench.md](differential-bench.md) | Дифференциальный стенд «наш эмулятор vs эталон», отчёт `differential-bench` v1 и кэш эталонных трасс |
| [corpus.md](corpus.md) | Корпусный прогон ROM: синтетика, manifest, классификация `starts/menu/gameplay/failed`, артефакты |
| [code-map.md](code-map.md) | Карта кода/данных без конфига (`code-map` v1): векторы, вызовы, jump-таблицы, fuzz-покрытие, кандидаты имён |
| [vdp-assets.md](vdp-assets.md) | Графика/спрайты/анимации/уровни/сцены из VDP-трасс (`vdp-assets` v1), ограничения эвристик |
| [data-map.md](data-map.md) | Таблицы данных/ASCII-тексты/правила из статических ссылок и трасс чтений ROM (`data-map` v1) |
| [mutability-markup.md](mutability-markup.md) | Разметка изменяемости (`mutability-markup` v1): сущности/функции, привязки адресов памяти (роли/доступ), события и точки-хуки; перенос в Base Pack.markup |
| [bindings.md](bindings.md) | Слой `bindings`: подмена спрайтов/сцен/палитр/музыки и SFX без изменения логики; `RemakePack.bindings`, `PresentationBindings`, проекция Base+Project, палитра VDP точной копии |
| [overrides.md](overrides.md) | Слой `overrides`: замена функции по имени/адресу с контрактом (входы/выходы/регистры/память), проверка совместимости и трасс, `RemakePack.overrides`, Runtime-реестр |
| [studio-ui.md](studio-ui.md) | Studio UI: маршруты `/studio/...`, снимок `StudioWorkspaceSnapshot`, редакторы палитр/спрайтов/уровней/звука как слои Project, инспектор сущностей, timeline, diff PNG-кадров, hot reload, конфликты и регрессии |
| [patches-rebase.md](patches-rebase.md) | Слой `patches`: правка открытой логики TS/diff/text по `function`/`open`/`asset` ID, проверка экспорта; перебазирование Project на новую Base Pack, отчёт конфликтов, CLI `rebase-project`, Studio `POST /api/rebase` |
| [studio-assistant.md](studio-assistant.md) | ИИ-ассистент Studio: контекст только Base Pack/markup/SDK, zod-валидация `StudioEdit`/SDK-хуков, подтверждение headless-прогоном `GameRuntime`, `POST /studio/<game>/api/assistant`, внедрение LLM из CLI |
| [publish-export.md](publish-export.md) | Публикация и экспорт проекта: `POST /studio/<game>/api/publish`, внедряемый `StudioPublishService`, `project-export` v1 (JSON-слои отдельно от базы), `POST /api/export-project`, CLI `export-project` |
| [semantic-lift.md](semantic-lift.md) | Автоаннотация и подъём M68k IR в читаемый TS по подсистемам (`lifted-program` v1, CLI `lift-ir`) |
| [semantic-migration.md](semantic-migration.md) | «Удушающая» миграция подсистем (`input → movement → ai → combat → hud → menu → map`) с пошаговой заменой функций lifted-program и сверкой с точным ядром (`subsystem-migration` v1, CLI `migrate-subsystems`) |
| [generated-rules.md](generated-rules.md) | Автогенерация правил и данных без адаптеров под игру (`generated-rules` v1, GameplayAsset, CLI `generate-rules`) |
| [semantic-coverage.md](semantic-coverage.md) | Метрика «доля пересказанного кода» и рост от версии к версии (`semantic-coverage` v1 + входной манифест `semantic-retelling` v1, CLI `semantic-coverage`) |
| [sound-map.md](sound-map.md) | Звук из трасс: Z80 ROM-окно, PCM трассы, GEMS-песни/таблицы патчей через существующие парсеры (`sound-map` v1) |
| [autoconfig.md](autoconfig.md) | Автогенерация `autoconfig` v1 с evidence/confidence из `code-map`/`data-map`/`sound-map`/`vdp-assets`; diff с ручным конфигом игры |
| [corpus-metrics.md](corpus-metrics.md) | Метрики авторазбора по корпусу (`corpus-metrics` v1): покрытие кода, доля разобранных данных, частые пробелы |
| [m68k-ir.md](m68k-ir.md) | M68k → IR (`m68k-ir` v1) с точной семантикой флагов, TS/WASM-бэкенды из одного IR, AOT-манифест `native-core` и CLI `recompile` |
| [m68k-linked-program.md](m68k-linked-program.md) | Линковка всей программы (`m68k-linked-program` v1): функции ROM/RAM, jump-таблицы, указатели-цели `"pointer"`, косвенные вызовы с проверкой границ (`indirect-bounds`), сегменты данных, `linked-core` v1 и `recompile --link` |
| [hle-genesis.md](hle-genesis.md) | HLE-устройства Genesis (память/зеркала, VDP, звук, контроллеры), прерывания и таймеры, покадровая синхронизация и исполнитель рекомпилированного ядра (`runM68kHle`, `recompile --link --run`) |
| [m68k-equivalence.md](m68k-equivalence.md) | Дифференциальная эквивалентность HLE-ядра против оракула на скриптах/fuzz (`m68k-equivalence` v1, CLI `equivalence`), объективные аудио-метрики, векторные исключения и запасная динамическая интерпретация |
| [exact-core-base-pack.md](exact-core-base-pack.md) | Артефакт «точное ядро» (`exact-core` v1) в Base Pack (локально, base-only ассеты), карта функций с реализациями для диспетчера (`resolveBasePackFunctionMap`), экспорт из `extracted/<game>/core/` |
| [vdp-renderer.md](vdp-renderer.md) | Браузерный VDP Runtime: модель/рендерер из VRAM/CRAM/регистров, снимки `vdp-state` v1, палитровые циклы, Canvas 2D backend, golden-сверка `vdp-golden` с оракулом |
| [audio-hardware.md](audio-hardware.md) | Браузерное звуковое железо Runtime: `GenesisAudioHardware` (YM2612 + SN76489 + DAC, покадровая синхронизация/захват PCM), AudioWorklet-процессор и клиент, HLE Z80-драйвер (`SoundBank` → регистры), ограничения |
| [input-regions-saves.md](input-regions-saves.md) | Ввод клавиатуры/геймпада 3/6 кнопок (TH-протокол), регионы NTSC/PAL и тайминг, SRAM картриджа, save states `remake-save-state` v1, reset |
| [native-scenes.md](native-scenes.md) | Сцены `native` в паке, образ ROM `program.linked.rom` в `exact-core`, `NativeCoreSession` (WASM-ядро на браузерной HLE), `?mode=fidelity`/переключатель, Dune T4 (кадры/RAM/аудио-метрики), изоляция звука режимов, byte-проверка ассетов и ограничения |
| [runtime-performance.md](runtime-performance.md) | Производительность точной копии (батч WASM/ленивая синхронизация HLE, 60 fps), `runNativeHeadless` и `?headless=1`, бюджеты размера/старта (`build.json.budgets`, `browser-corpus`), корпус `corpus --browser` |
| [browser-testing.md](browser-testing.md) | Dev-only E2E продукта в настоящем браузере и локальный MCP-сервер верификации `browser-verify`: Playwright Chromium в gitignored `workspace/browsers/`, общая обвязка `scripts/browser-harness.mjs`, `scripts/mcp-browser.mjs` (8 семантических тулов), сценарии `tests/browser-e2e.test.ts`/`tests/mcp-verify.test.ts` и отдельный гейт `npm run test:e2e` |
| [process-queue.md](process-queue.md) | Очередь «обработать всё» (CLI `process-all`): обход `workspace/roms`, кэш по хэшу ROM, параллельные дочерние задачи, продолжаемость после прерывания, режимы `exact`/`remake`, отчёт `process-queue` v1 и `process-queue-cache` |
| [quality-passport.md](quality-passport.md) | Паспорт качества A/B/C/D (CLI `quality-passport`): критерии грейдов, причины и кластеры «одна причина — много игр», автоочередь доработок с потенциалом грейда, перепрогон корпуса по fingerprint/improvement и история `quality-passport` v1 |
| [game-budgets.md](game-budgets.md) | Бюджеты на игру (CLI `game-budgets`): лимиты времени/размера/стоимости ИИ, конфиг `game-budgets-config` v1, журнал `game-usage` v1, отчёт `game-budgets` v1, запись использования и безопасное измерение `extracted/<game>/` |
| [contract-versions.md](contract-versions.md) | Версии контрактов и миграции (CLI `migrate-contracts`): реестр `CONTRACT_DESCRIPTORS`/`detectContractDocument`, цепочки `ContractMigration`, отчёт `contract-migrations` v1, dry-run/`--write`/`--check` |
| [legal-contour.md](legal-contour.md) | Правовой контур (CLI `legal-contour`): ROM и производные только локально; режимы web-сборки `local-build`/`remake-project`/`own-rom-build`, декларация `build.json.legal`, отчёт `legal-contour` v1 и Studio-режим публикации |
| [service-extraction.md](service-extraction.md) | Шаг 15.5: отдельные сервисы/HTTP и Registry осознанно отложены до реальных потребителей — текущее состояние, триггеры переоткрытия и контур будущего выделения |

См. также [docs/architecture.md](../docs/architecture.md) (устройство монорепозитория и контракты), [docs/cli.md](../docs/cli.md) (команды), [ROADMAP.md](../ROADMAP.md) (план и статусы) и [docs/history.md](../docs/history.md) (архив записей «Реализовано»).
