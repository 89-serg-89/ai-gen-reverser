# Аудит Этапа 5 (ai-gen-reverser)

Дата: 2026-12-17. Аудируемое состояние: рабочее дерево на `cfbfab3` (этап 5.2) + незакоммиченные файлы 5.3 (`FullReverseAgent`, `full-report.ts`, тесты, обновления `index.ts`/README/ROADMAP/AGENTS).

## Вердикт

Этап 5 (5.1–5.3) в основном реализован и работоспособен: `npm test` — 30 файлов passed | 1 skipped (31), 260 тестов passed | 7 skipped (267) (на хосте нет `r2`, поэтому пропущены r2-сьюты `cli-logic`, `cli-full-reverse` и `disassembler`; Dune-сьюты без r2 прошли), `npm run typecheck` и `npm run build` — без ошибок. Детерминированный конвертер M68k→TS, анализ сигнатур, `LogicAnalyzerAgent`/`TeamLeadAgent` и `full-reverse` с `manifest.json`/`report.md` собраны, покрыты тестами и дают осмысленный результат на Dune (3 функции логики, драйвер, MIDI, графика, `ok: true`). Блокеров P0 нет, но перед закрытием этапа стоит исправить P1: нарушение атомарности записи функций на пути `TeamLeadAgent`/`full-reverse`, семантически неверную генерацию для read-modify-write инструкций с `(An)+`/`-(An)` и потерю DBcc-ветвей в анализе сигнатур; также есть P2 по валидации LLM-ветки, отчёту, документации и незакоммиченному состоянию 5.3.

## Сильные стороны (≤5)

1. **Чёткое разделение детерминированного ядра и LLM-слоя**: `src/core/m68k.ts`, `src/core/logic.ts`, `src/core/full-report.ts` не зависят от LLM; числа/адреса/пути в отчёте и манифесте рендерятся только из манифеста (`renderFullReportMarkdown`), LLM отвечает лишь за поиск/имена/описания.
2. **Политика безопасности выдержана**: запись результатов идёт через `resolveExtractedOutputPath`/`resolveExistingInsideWorkspace` (path-guard + symlink realpath), r2 запускается через `execFile` с argv, LLM-ответы валидируются zod-схемами с запретом `sub_<addr>` и feedback-повтором, в большинстве мест используется `Object.hasOwn`.
3. **Хорошая тестовая база для этапа**: 260 тестов, включая `m68k.test.ts` (в т.ч. исполнение сгенерированной функции на mock-памяти), `logic-converter-tool.test.ts`, `logic-analysis.test.ts`, `logic-analyzer-agent.test.ts`, `full-report.test.ts`, `full-reverse-agent.test.ts`, CLI smoke на фикстуре и Dune-сьюты без r2; тесты изолируют workspace через `WORKSPACE_PATH` и не коммитят ROM/ассеты.
4. **Продуманный пайплайн 5.3**: секции графика/звук/логика независимы, ошибки не прерывают остальные, статусы `ok/partial/failed`, `manifest.ok` и код возврата CLI согласованы, отчёт и манифест пишутся даже при ошибках секций (если ROM распарсен).
5. **Внятная база знаний и эвристики**: `knowledge/m68k-to-ts.md` и `knowledge/logic-patterns.md` описывают соглашения, ограничения и паттерны Genesis; `logic.ts` даёт evidence/confidence и SI-подобные подсказки имён, а `scanRomForSignatureCandidates` предлагает кандидатов без LLM.

## Проблемы

### P0

Нет.

### P1

#### P1-1. `TeamLeadAgent`/`full-reverse` нарушают атомарность записи логики и оставляют «теневые» файлы/ассеты при ошибке на N-й функции
- **Файлы/строки:** `src/agents/team-lead-agent.ts:60-69`, `src/agents/full-reverse-agent.ts:319-371`, `src/agents/logic-analyzer-agent.ts:386-404`, `knowledge/logic-patterns.md:23-24`.
- **Суть:** `LogicAnalyzerAgent.analyze(romPath)` (без `functionKey`) конвертирует все функции в память и только затем пишет файлы — это покрыто тестом. Но `TeamLeadAgent` для каждой функции вызывает `analyze()` отдельно (`{ functionKey: key, plan }`), поэтому каждая функция сразу пишется на диск и регистрируется в `sharedContext`. Если вторая/третья функция падает, исключение выбрасывается из `TeamLeadAgent`, `FullReverseAgent.runLogic` ловит его и возвращает `{ status: "failed" }` без `functions`; при этом уже записанные `.ts` остаются на диске, а ассеты — в `sharedContext`. В `report.md` логика показана как failed без функций, а в манифесте этих ассетов нет. Документированная гарантия «при ошибке на N-й функции частичных `.ts` и ассетов не остаётся» для основного пути `analyze-logic`/`full-reverse` не выполняется.
- **Почему важно:** пользователь получает противоречивое состояние (файлы есть, отчёт/манифест их не знают), а `sharedContext` загрязняется ассетами от неуспешной секции; для `full-reverse` это ломает достоверность манифеста и идемпотентность повторных запусков.
- **Фикс:** в `TeamLeadAgent` либо (а) вызывать `analyzer.analyze(romPath, { plan, functionKey: options.functionKey })` один раз для всего плана (атомарная ветка уже есть), либо (б) оборачивать каждую итерацию в `try/catch`, продолжать остальные функции, возвращать `functions` + `failures` и в `FullReverseAgent` давать секции статус `partial` с `error`/`warnings`; при откате в `LogicAnalyzerAgent.analyze` не удалять существовавшие до запуска файлы (см. P2-4). Добавить тест на падение второй функции через `TeamLeadAgent` и `FullReverseAgent`.

#### P1-2. Read-modify-write инструкции с `(An)+`/`-(An)` генерируют семантически неверный TS (двойной инкремент/декремент и запись не по тому адресу)
- **Файлы/строки:** `src/core/m68k.ts:542-557, 617-632` (`planRead`/`planWrite` для `postinc`/`predec`), `695-745` (`emitAddSub`), `747-779` (`emitImmediateArithmetic`), `781-816` (`emitLogic`), `851-875` (`emitShift`), `877-916` (`emitBitOp`), `1390-1408` (`tas`).
- **Суть:** для RMW-инструкций код сначала вызывает `planRead(dst)`, затем `planWrite(dst)`. Для `(a0)+` `planRead` добавляет `a0 = (a0 + n) >>> 0` в `after`, `planWrite` пишет в уже увеличенный `a0`, а затем ещё раз увеличивает `a0` в своём `after`. Проверено на `not.w (a0)+`: генерируется `const _d = read16(a0); a0 = (a0 + 2) >>> 0; ... write16(a0, _v); a0 = (a0 + 2) >>> 0;`. Для `-(a0)` аналогично двойной декремент. Это затрагивает `add/sub/addi/addq/and/or/eor/not/neg/lsl/…/bchg/bclr/bset/tas` с alterable memory `(An)+`/`-(An)`.
- **Почему важно:** это не эмулятор, но конвертер заявлен как детерминированный перевод с сохранением семантики; молча неверный TS опаснее явного `TODO(unsupported)`, потому что выглядит валидным и может быть принят за основу ремейка.
- **Фикс:** для RMW-операций вычислять эффективный адрес один раз (например, `const _ea = (a0) >>> 0` до side-effect, затем `read*(_ea)` и `write*(_ea)`, а инкремент/декремент применять один раз после записи); либо как минимум отказываться от `postinc`/`predec` в `planRead`/`planWrite` для RMW-путей и генерировать `// TODO(unsupported)` с предупреждением. Добавить тесты на `not.w (a0)+`, `add.w d0, (a0)+`, `addq.w 1, -(a0)`, `bset d0, (a0)+`.

#### P1-3. `branchTarget` в `core/logic.ts` не распознаёт DBcc-ветви, из-за чего теряются обратные переходы циклов
- **Файлы/строки:** `src/core/logic.ts:73-84` (регулярка `^(b[a-z]{1,2}|bra|bsr)$` на строке 75), вызов в `117-130`.
- **Суть:** в `branchTarget` заложена обработка DBcc (`/^db/.test(base)` → `operands[1]`), но предварительная проверка регуляркой не пропускает `dbf`/`dbra`/`dbcc` (база начинается с `d`). В результате `analyzeM68kInstructions` для `0x00000200 51c8fffe dbf d0, 0x000001fe` возвращает `backwardBranches: 0`, тогда как `bra`/`bne` на тот же адрес дают `1`. Из-за этого DBcc-циклы не учитываются в `backwardBranches`, не распознаётся `main-loop`/`vblank-wait`, а кандидаты, найденные сканом по порту, могут не пройти проверку сигнатурой.
- **Почему важно:** авто-обнаружение ключевых функций (`source: "signatures"`) и авто-имена (`mainLoop`, `waitForVBlank`) опираются на `backwardBranches`; распространённые циклы на `DBcc` (типичны для M68k) сейчас невидимы для эвристики.
- **Фикс:** расширить условие в `branchTarget` до `^db[a-z]{1,3}$` (или проверять `^db` отдельно) и выбирать цель из `operands[1]`; в `analyzeM68kInstructions` различать `bsr`/`db*`; покрыть тестами `dbf`, `dbra`, `dbcc` в `tests/logic-analysis.test.ts`.

### P2

#### P2-1. LLM-ветка `LogicAnalyzerAgent` использует неинжектированный дизассемблер в tools и допускает запись файлов на этапе планирования
- **Файлы/строки:** `src/agents/logic-analyzer-agent.ts:188-199`, `160-161`, `580-610`; `src/tools/logic-converter-tool.ts:113-121, 158-163`.
- **Суть:** в конструкторе `this.tools = [new DisassemblerTool(), this.extractor, this.converter, this.workspace]`: `converter` создан с переданным `options.disassembler`, а инструмент `disassemble` — с настоящим `DisassemblerTool`. В тестах и при подмене дизассемблера LLM-ветка может обращаться к реальному r2. Кроме того, системный промпт требует вызывать `translate_m68k_function` «БЕЗ outputPath», но схема инструмента разрешает `outputPath`, и ничто не мешает LLM записать `.ts` во время discovery до валидации/атомарной записи.
- **Почему важно:** нарушается предсказуемость/атомарность LLM-планирования (при невалидном итоговом ответе после двух попыток файлы от LLM-проб остаются), а тестовая инъекция не покрывает весь путь LLM.
- **Фикс:** обернуть `this.disassembler` в `Tool` с именем `disassemble` для `this.tools`; для discovery либо использовать отдельный экземпляр конвертера без поддержки `outputPath` (или отклонять `outputPath` в discovery-режиме), либо не включать `outputPath` в описание/схему инструмента для LLM-ветки. Добавить тест, где fake-LLM вызывает инструменты.

#### P2-2. LLM-валидация не ловит коллизии snake_case имён и не ретраит ответ; `isValidTsIdentifier` пропускает `__proto__`
- **Файлы/строки:** `src/agents/logic-analyzer-agent.ts:592-610` (валидация), `305-318` (коллизии в `analyze`), `95-97, 99-127` (имена), `src/core/m68k.ts:120-122`.
- **Суть:** LLM может вернуть `readJoystickInput` и `read_joystick_input` — обе проходят zod и `isMeaningfulLogicName`, конвертируются, а затем `analyze()` падает на коллизии файла `read_joystick_input.ts` уже без feedback-повтора. Также `isValidTsIdentifier("__proto__")` возвращает `true`; в `discoverFunctionsBySignatures` ключи пишутся в обычный объект `functions[name] = ...`, что для `__proto__` меняет прототип объекта.
- **Почему важно:** невалидный для анализа ответ LLM не приводит к retry, хотя схема формально пройдена; спец-ключи — гигиеническая дыра в валидации имён.
- **Фикс:** при LLM-валидации проверять уникальность `logicFunctionFileName(key)` и отклонять `__proto__`/`constructor`/`prototype` в `isValidTsIdentifier`/`isMeaningfulLogicName`; для накопления `functions` использовать `Object.create(null)` или `Map`. Добавить тест на дубли snake_case и спец-имена.

#### P2-3. `LogicConverterTool` теряет `analysis.warnings`; предупреждения конвертера извлекаются регекспом из готового TS
- **Файлы/строки:** `src/tools/logic-converter-tool.ts:147-155, 165-179`; `src/core/m68k.ts:1642-1648, 1699-1718`.
- **Суть:** `analyzeM68kDisassembly` возвращает `warnings` (например, «VDP status port referenced without a backward branch»), но инструмент берёт только `signatures`/`suggestedName` и не отдаёт их в `data` или комментарии. В конвертере `ctx.warnings` на каждую инструкцию создаётся (`m68k.ts:1647`), но `generateTypeScript` его не возвращает; вместо этого `convertM68kToTypeScript` ищет строки `// TODO(unsupported):` в уже сгенерированном TS. Если `description`/комментарий содержит подстроку `// TODO(unsupported):`, она попадёт в `warnings` как «неподдерживаемая инструкция»; кроме того, перевод выполняется дважды.
- **Почему важно:** теряется часть диагностики для агента/пользователя, а эвристика по тексту TS хрупка и даёт ложные срабатывания.
- **Фикс:** собирать `warnings` непосредственно из `translateInstruction` (пробросить массив через `generateTypeScript`/`convertM68kToTypeScript`), добавить `analysis.warnings` в результат инструмента и/или в шапку TS; убрать повторный матчинг по строке.

#### P2-4. Откат записи в `LogicAnalyzerAgent.analyze` удаляет ранее существовавшие файлы; запись не атомарна
- **Файлы/строки:** `src/agents/logic-analyzer-agent.ts:386-403`.
- **Суть:** `writtenFiles.push(item.absOut)` выполняется после `writeFileSync`, даже если файл уже существовал (перезаписывается). При ошибке записи следующего файла цикл `unlinkSync` удаляет все `writtenFiles`, включая прежние версии файлов, которые были до запуска. Плюс `writeFileSync` без временного файла/rename может оставить обрезанный `.ts` при аварийном завершении.
- **Почему важно:** повторный запуск `analyze-logic` с частичной ошибкой может уничтожить предыдущие результаты пользователя.
- **Фикс:** писать во временный файл рядом и делать `rename`, а для отката хранить снимок прежнего содержимого (или писать только новые файлы и не перезаписывать существующие без бэкапа); фиксировать список только реально созданных файлов.

#### P2-5. В `report.md` не выводятся `header.warnings`; возможны неэкранированные переводы строк в `description`/`warnings`
- **Файлы/строки:** `src/core/full-report.ts:122-138, 234-245, 265-271`.
- **Суть:** `manifest.header.warnings` (например, предупреждения о невалидном заголовке/чексумме) не попадают в раздел `## Warnings` и не отображаются в шапке отчёта — они видны только в `manifest.json`. Также `fn.description` в списке `Descriptions` и `manifest.warnings`/`logic.warnings` вставляются как есть, без нормализации `\n`/Markdown-экранирования (в отличие от таблиц, где есть `escapeCell`).
- **Почему важно:** пользователь, читающий только `report.md`, может не увидеть проблем с ROM; многострочные описания/ошибки ломают структуру Markdown.
- **Фикс:** добавить `header.warnings` в раздел Warnings (с префиксом `Header:`) и применить нормализацию строк/экранирование к списковым значениям; обновить `full-report.test.ts`.

#### P2-6. Устаревшая документация и незакоммиченное состояние 5.3
- **Файлы/строки:** `knowledge/m68k-to-ts.md:47-50` (в аргументах/результате `LogicConverterTool` не указаны `description`, `signatures`, `suggestedName`), `knowledge/logic-patterns.md:181-182` («Полный `full-reverse`/TeamLead для всех этапов … следующие подэтапы ROADMAP» — уже неверно после 5.3), `README.md:69` (перечислены этапы 1–3 и только 5.1 при упоминании реализованного), `README.md:244-249` (в списке `knowledge/` нет `logic-patterns.md`), `package.json:11-17` (нет npm-скриптов `analyze-function`/`extract-palette`, хотя CLI-команды есть).
- **Суть:** документация частично описывает состояние до 5.2/5.3; `git status` показывает, что `src/agents/full-reverse-agent.ts`, `src/core/full-report.ts`, `tests/full-report.test.ts`, `tests/full-reverse-agent.test.ts`, `tests/cli-full-reverse.test.ts` и правки `index.ts`/README/ROADMAP/AGENTS не закоммичены, хотя ROADMAP помечает 5.3 как реализованный.
- **Почему важно:** процесс проекта требует закрывать этап коммитом `step N: ...` с зелёными test/typecheck/build; новый участник/CI на `main` не увидит 5.3, а knowledge-документы вводят в заблуждение (в т.ч. будущий RAG по `knowledge/`).
- **Фикс:** синхронизировать `knowledge/m68k-to-ts.md` (поля `description`, `signatures`, `suggestedName`), `knowledge/logic-patterns.md` (ограничения после 5.3), README (этапы/knowledge/скрипты) и закоммитить 5.3 отдельным коммитом `step 5.3: ...` после закрытия P1.

## Пробелы тестов

- **Семантика RMW-инструкций и эффективных адресов**: нет тестов на `(An)+`/`-(An)` в качестве назначения для `add/sub/addi/addq/and/or/eor/not/neg/shift/bit/tas` (именно там найден двойной инкремент/декремент), на `movem` с `sp`/перекрытием базового регистра, `dbra`/`dbf` в конвертере (есть только базовый `dbf` в `m68k.test.ts` строкой ниже, но не в `logic-analysis.test.ts`), флаги `_setAddFlags`/`_setSubFlags`/`_shift`/`div` на граничных значениях (переполнение, borrow, знаковое расширение).
- **`core/logic.ts`**: нет тестов на DBcc-обратные ветви (`dbf`/`dbra`/`dbcc`) и на соответствующие `suggestedName`/`main-loop`/`vblank-wait`; нет тестов на `branchTarget` для `bra`/`Bcc` с операндами-регистрами и на `referencedPorts` для всех портов из `SIGNATURE_PORTS`.
- **Атомарность и частичные ошибки пайплайна**: тест `logic-analyzer-agent.test.ts:216-224` проверяет атомарность только прямого `analyze()` со всем планом; нет теста на падение N-й функции через `TeamLeadAgent`/CLI `analyze-logic`, на статус `partial` звука в `FullReverseAgent` (драйвер ok / музыка failed и наоборот), на CLI `full-reverse` с частичным успехом и на отсутствие «теневых» файлов/ассетов в `sharedContext` после ошибки.
- **LLM-ветка `LogicAnalyzerAgent`**: нет теста, где LLM реально вызывает инструменты (`disassemble`, `translate_m68k_function`, `extract_bytes`), нет проверки, что `disassemble` использует инжектированный дизассемблер, что `outputPath` запрещён/не создаёт файлы на этапе discovery, нет теста на дубли snake_case ключей и на спец-ключи (`__proto__`, `constructor`, `prototype`), нет теста на невалидный `description` с `// TODO(unsupported):` и на сохранение `analysis.warnings`.
- **`full-report.ts`**: нет теста на `header.warnings` в отчёте, на многострочные `description`/`warnings`, на `status: "partial"` для логики (сейчас тип допускает, но рендер и `full-reverse` не покрывают), на экранирование обратных кавычек/переводов строк в путях/заголовках; `full-reverse` тест проверяет только «всё ok» и «всё failed».
- **`LogicConverterTool`/CLI**: нет тестов на границы ROM (`address = fileSize - 1`, `address = 0`, отрицательный/дробный address), на `instructionCount` строкой/NaN через прямые вызовы, на symlink-escape для `outputPath` через сам инструмент (path-guard тестируется отдельно), на CLI `analyze-function` с невалидным `instructionCount`/отсутствующим адресом, а r2-зависимые CLI smoke-тесты (`tests/cli-logic.test.ts`, `tests/cli-full-reverse.test.ts`) на хосте без r2 пропускаются — нужен прогон в Docker с реальным `r2`/Dune ROM.
- **Интеграция с Dune**: нет отдельного теста `analyze-logic`/`full-reverse` именно на Dune-конфиге (`logic.functions` из `dune.json`) — Dune-сьюты покрывают парсер, графику, драйвер, MIDI, но не Этап 5; это стоит добавить (хотя бы проверку, что все функции из `dune.json` конвертируются и попадают в `manifest.json`).
