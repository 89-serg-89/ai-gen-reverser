# Аудит ai-gen-reverser

> **Статус: ВЫПОЛНЕН (2026-12-16).** Все пункты P0, P1, P2 и пробелы тестов закрыты в рабочем дереве.
> Проверки на хосте: `npm test` — 13 файлов, 90 passed | 2 skipped (r2-тесты пропущены, т.к. radare2 отсутствует на хосте);
> `npm run typecheck` и `npm run build` — успешно.
> Проверки в Docker: `docker compose build` — успешно; `docker compose run --rm --entrypoint npm ai-reverser test` — 13 файлов, 92 passed (включая r2-тесты и Dune ROM).
> Детали выполнения — в разделе «Статус выполнения» в конце документа.

Дата: 2026-12-15
Аудируемый коммит: `3a5775c work step 1` (рабочее дерево содержит незакоммиченные правки `README.md` и неотслеживаемые `AGENTS.md`, `.opencode/`, `opencode.json`).

## Краткое резюме

Этап 1 (базовые инструменты ROM) в целом реализован и покрыт тестами на синтетической фикстуре: `RomParserTool`, `AssetExtractorTool`, `DisassemblerTool`, `WorkspaceTool`, `GitTool`, `CommandTool` и `CommandPolicy` присутствуют, `npm test`, `npm run typecheck` и `npm run build` проходят. Однако проект **не готов к Этапу 2**: agent-цикл формирует историю сообщений в собственном формате (`toolCalls` / `toolCallId`) и отправляет её в OpenAI API без преобразования в `tool_calls` / `tool_call_id`, из-за чего второй шаг tool-calling с высокой вероятностью упадёт с ошибкой 400. Кроме того, `RomInspectorAgent` генерирует числа и отчёт через LLM (нарушение конвенции AGENTS.md о детерминированном рендере из `RomInfo`), не гарантирует сохранение `header.md`, а `GitTool` не может закоммитить отчёт из-за `.gitignore` (`workspace/extracted/`) и отсутствия `.git` в Docker-образе. Есть существенные обходы в `CommandPolicy` (bare-relative пути, `node`, `find -exec`, произвольный `git`). До старта Этапа 2 нужно закрыть P0 и ключевые P1.

## Результаты проверок

| Команда | Результат |
| --- | --- |
| `npm test` (vitest v5.1.2) | **5 test files passed (5), 38 passed \| 3 skipped (41)**, ~0.9 c. |
| `npm run typecheck` (`tsc -p tests/tsconfig.json`) | **Успешно, exit code 0, ошибок нет.** |
| `npm run build` (`tsc`) | **Успешно, exit code 0, ошибок нет.** |

Причины 3 пропущенных тестов (подтверждено verbose-прогоном и кодом):
- `tests/rom-parser.test.ts:86` — dune-сьют пропущен, т.к. `tests/helpers/fixture-rom.ts:55` ищет `workspace/roms/dune.gen`, а фактический файл лежит в `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen`.
- `tests/disassembler.test.ts:42` и `tests/disassembler.test.ts:53` — пропущены, т.к. `r2` отсутствует на хосте (`hasRadare2()` возвращает `false`); dune-сьют дополнительно пропущен из-за несовпадения пути `DUNE_PATH`.

Проверка секретов: `.env` присутствует на диске, но в индекс git не добавлен (`git ls-files .env` пуст), `.gitignore:8` его исключает. Содержимое `.env` аудитором не раскрывалось.

## Сильные стороны (≤5)

1. **Хорошая граница безопасности инструментов**: `path-guard.ts` + `resolveInsideWorkspace` используются в `RomParserTool`, `AssetExtractorTool`, `DisassemblerTool`, `WorkspaceTool`; пути вне workspace отклоняются, есть тесты на `../`, `/etc/passwd` и абсолютные пути.
2. **Аккуратная реализация парсинга заголовка и чексуммы**: корректная сумма 16-битных BE-слов от `0x200` (`rom-parser-tool.ts:103-110`), обработка нечётного хвостового байта, предупреждения по консоли/ROM end/entry point, тесты на фикстуре.
3. **Безопасное исполнение процессов**: `execFile` без shell (`command-tool.ts:36`, `git-tool.ts:28`, `disassembler-tool.ts:74`), ограничения `maxBuffer`/`timeout`, передача `--` перед путями в git add, валидация r2-флага `-c` на опасные payload.
4. **Внятная структура ядра и типов**: разделение `core/tools/agents/types`, единый `Tool`-интерфейс, `MessageBus`, `SharedContextManager`, строгий TypeScript (`strict: true`, NodeNext с `.js`-импортами).
5. **Рабочая тестовая база без бинарников в git**: синтетическая фикстура `tests/helpers/fixture-rom.ts` с валидным заголовком/чексуммой, тесты изолируют workspace через `WORKSPACE_PATH`; Docker/Compose и README дают понятную точку входа.

## Проблемы

### P0 — блокеры Этапа 2

#### P0-1. Некорректный формат сообщений OpenAI в agent-цикле
- **Файлы/строки:** `src/core/agent.ts:35-55`, `src/core/llm-provider.ts:39-43,48-56`, `src/types/index.ts:16-21`.
- **Суть:** история хранит assistant-сообщение с полем `toolCalls` (camelCase), а tool-сообщение — с `toolCallId`; в `OpenAIProvider.chat` массив `Message[]` приводится к `OpenAI.ChatCompletionMessageParam[]` без маппинга. OpenAI ожидает у assistant `tool_calls: [{ id, type: "function", function: { name, arguments: "<json string>" } }]`, а у tool — `role: "tool"`, `tool_call_id`, `content`. Кроме того, assistant-сообщение добавляется только при `if (response.content)` (`agent.ts:35`): при типичном ответе «только tool_calls, content пустой» в историю не попадает запись с `tool_calls`, и следующий запрос содержит tool-ответы без предшествующего assistant tool call.
- **Почему важно:** любой агент с инструментами (включая `RomInspectorAgent` на Этапе 2) ломается на второй итерации после первого tool call: API вернёт 400/ошибку валидации сообщений. Без этого Этап 2 неработоспособен.
- **Фикс:** в `BaseAgent` всегда добавлять assistant-сообщение при наличии `content` или `toolCalls`; в `OpenAIProvider.chat` явно сериализовать `Message[]` в OpenAI-формат (assistant: `content: content || null`, `tool_calls` с `arguments: JSON.stringify(...)`, без `tool_calls` если их нет; tool: `tool_call_id` + string content). Добавить unit-тесты на последовательность сообщений (см. раздел ниже).

#### P0-2. RomInspectorAgent не соответствует конвенции детерминированного отчёта и не гарантирует `header.md`
- **Файлы/строки:** `src/agents/rom-inspector-agent.ts:12-46`, `src/index.ts:54-61`, `AGENTS.md` (конвенция «Числа/адреса в отчётах — детерминированный рендер из RomInfo, не через LLM»), `ROADMAP.md:36-45`.
- **Суть:** системный промпт поручает LLM самому прочитать заголовок, сгенерировать Markdown-отчёт и сохранить его в `workspace/extracted/<game>/header.md`. Нет детерминированного рендерера `RomInfo -> Markdown`, нет проверки факта записи файла, путь и имя `<game>` выбираются LLM произвольно. Агент также не сохраняет `RomInfo` в `sharedContext` (для передачи точки входа дальше на Этап 3).
- **Почему важно:** нарушается ключевая конвенция проекта (числа/адреса не должны проходить через LLM), результат `inspect` невоспроизводим, возможны галлюцинации в чексумме/адресах и отсутствие файла `header.md` после успешного завершения. Это прямой блокер результата Этапа 2.
- **Фикс:** вынести `renderHeaderMarkdown(info: RomInfo): string` в отдельный модуль (например, `src/core/report-renderer.ts` или `src/agents/header-report.ts`), покрыть тестами; в `RomInspectorAgent`/команде `inspect` детерминированно вызвать `RomParserTool` (или парсер напрямую), отрендерить отчёт, записать его через `WorkspaceTool` в вычисленный путь `extracted/<game>/header.md`, обновить `sharedContext.setRomInfo`. LLM можно оставить только для необязательного текстового комментария/интерпретации, не для чисел. Определять `<game>` из `games-configs` (по `romFile`) или из безопасного slug имени файла/заголовка.

#### P0-3. `GitTool` не может закоммитить результат инспекции
- **Файлы/строки:** `src/tools/git-tool.ts:49-55` (строка 51 `git add -- .`), `.gitignore:35,38`, `Dockerfile:12-34`, `docker-compose.yml:8-11`.
- **Суть:** `workspace/extracted/` исключён в `.gitignore:38`, поэтому `git add -- .` не добавит `header.md`. В Docker-образ `.git` не копируется и не монтируется, поэтому `git commit` в контейнере упадёт с «not a git repository». При запуске на хосте `git add -- .` добавляет вообще все изменения репозитория (включая неотслеживаемые `AGENTS.md`, `opencode.json`, `.opencode/`), а не только результаты агента.
- **Почему важно:** системный промпт RomInspector требует commit, ROADMAP Этапа 3 требует автокоммит извлечённых ассетов. Сейчас это либо молчаливый провал коммита, либо коммит посторонних файлов.
- **Фикс:** добавить `--force`/явный список только для `workspace/extracted/<game>/...` либо изменить правило ignore (например, игнорировать только крупные бинарники, но не `header.md`/`*.md`/JSON), ограничить `git add` явными путями внутри `workspace/extracted`, обрабатывать отсутствие git-репозитория понятной ошибкой и задокументировать монтирование `.git` в Docker (или выполнять коммиты на хосте / отключить commit в контейнере).

### P1 — важные проблемы

#### P1-1. Обходы `CommandPolicy`: bare-relative пути, `node`, `find -exec`, `git` без ограничения подкоманд
- **Файлы/строки:** `src/tools/command-policy.ts:16-38` (white-list: `node` строка 37, `find` строка 31, `rm/mv/cp` 34-35, `git` 19), `src/tools/command-policy.ts:95-100` (проверка только аргументов, начинающихся с `/`, `./`, `../`), `src/tools/command-tool.ts:24-40`.
- **Суть:** для обычных команд проверка путей выполняется только если аргумент начинается с `/`, `./` или `../`. Поэтому аргументы вроде `.env`, `src`, `workspace` (bare relative) проходят проверку: `cat .env` прочитает секреты из корня приложения, `rm -rf src` удалит исходники, `find . -exec ...` выполнит произвольную команду. `node -e "..."` вообще не ограничен. На Windows абсолютный путь `C:\...` не начинается с `/`, поэтому проверка `pathAllowed` для него также не срабатывает (в git-ветке и общих командах). Для `r2` regex `R2_DANGEROUS_PAYLOAD` (`command-policy.ts:13`) не покрывает разделитель новой строкой, dot-команды (` . script`) и флаг записи `-w`.
- **Почему важно:** `CommandTool` — часть инфраструктуры безопасности, которую планируется давать агентам; при подключении агента к нему возможна утечка `.env`, порча репозитория/ROM или выполнение произвольных команд. Даже сейчас `GitTool` может получить `files` с Windows-абсолютным путём вне workspace.
- **Фикс:** валидировать все не-флаговые аргументы-пути (нормализовать `path.resolve`, учитывать Windows-диски через `path.isAbsolute`), ограничить `git` разрешёнными подкомандами/флагами, убрать `node` из whitelist или запретить `-e`/`--eval`, запретить опасные флаги `find` (`-exec`, `-delete`) и `rm`/`mv`/`cp` вне `workspace/extracted`, расширить regex опасных r2-команд (включая `\n`, `.`, `-w`). Добавить негативные тесты.

#### P1-2. `GitTool` коммитит всё рабочее дерево
- **Файлы/строки:** `src/tools/git-tool.ts:49-55` (`git add -- .`), `src/tools/git-tool.ts:44-47` (`add` с произвольными `files` от LLM).
- **Суть:** `commit` безусловно делает `git add -- .` в корне приложения. В host-режиме это захватывает незакоммиченные изменения кода/доков и неотслеживаемые файлы, не относящиеся к извлечённым данным.
- **Почему важно:** LLM-агент не должен коммитить произвольные изменения репозитория; риск случайного коммита секретов/мусора и потери контроля над историей.
- **Фикс:** ограничить пути коммита `workspace/extracted` (или переданным game-каталогом), не использовать `git add -- .`; валидировать `files` внутри workspace; по умолчанию коммитить только явно перечисленные файлы.

#### P1-3. `WorkspaceTool` позволяет LLM писать/удалять в `workspace/roms` и другие области workspace
- **Файлы/строки:** `src/tools/workspace-tool.ts:35-39,48-53,65-68`, `src/tools/path-guard.ts:13-17`.
- **Суть:** единственное ограничение — путь внутри `workspace`. Агент может перезаписать или удалить исходный ROM в `workspace/roms/...`, конфиги в `workspace/games-configs`, а также использовать symlink внутри workspace для выхода наружу (лексическая проверка `isInside` не раскрывает symlink; комментарий в `path-guard.ts:13` полагается на Docker, но на хосте/volume это не защищает).
- **Почему важно:** исходный ROM и конфиги — ценные входные данные; LLM-ошибка или инъекция могут их повредить. Symlink-escape — потенциальный выход за пределы workspace при запуске на хосте.
- **Фикс:** для `write/delete/mkdir` ограничить зону `workspace/extracted` (или явно запретить `roms`/`games-configs`), для чтения — разрешить `extracted` и `roms`, проверять `fs.realpath` для существующих родителей/цели (защита от symlink).

#### P1-4. Провайдер LLM небезопасно парсит аргументы tool calls и не имеет понятной обработки ошибок
- **Файлы/строки:** `src/core/llm-provider.ts:20-21,39-43,50-54`.
- **Суть:** `JSON.parse(tc.function.arguments)` без `try/catch`: пустая строка или обрезанный JSON от модели бросает исключение и роняет весь запуск без возможности вернуть ошибку инструменту. `new OpenAI({ apiKey: config.apiKey })` при отсутствии ключа падает неинформативно; `provider` в `LLMConfig` только `"openai"`, `baseURL`/другие провайдеры (Claude/Ollama из README) не поддержаны. `tools: openaiTools` передаётся даже когда `tools` не задан/пуст (лучше не передавать поле вовсе).
- **Почему важно:** LLM часто возвращает невалидный/пустой JSON аргументов; без устойчивого парсинга агент будет падать в середине Этапа 2/3 вместо возврата ошибки инструменту и retry.
- **Фикс:** оборачивать `JSON.parse` в `try/catch`, при ошибке возвращать tool-результат с ошибкой парсинга (или явный `LLMResponse` с ошибкой), проверять наличие API-ключа на уровне CLI с понятным сообщением, передавать `tools` только при непустом массиве, при необходимости добавить `baseURL`/поддержку других провайдеров.

#### P1-5. `index.ts` создаёт LLM-провайдер до валидации команды и не поддерживает не-LLM сценарии
- **Файлы/строки:** `src/index.ts:48-52`, `src/index.ts:54-81`.
- **Суть:** провайдер инициализируется для любой команды, включая заглушки `extract-graphics/sounds/analyze-logic/full-reverse` и неизвестные команды; при отсутствии `OPENAI_API_KEY` CLI упадёт раньше, чем сообщит о команде/покажет usage. Для детерминированного `inspect` (после фикса P0-2) LLM вообще может быть не нужен.
- **Почему важно:** усложняет запуск и тестирование, ломает UX для команд, которым ключ не нужен, мешает детерминированному Этапу 2.
- **Фикс:** разбирать/валидировать команду до создания провайдера; создавать LLM-провайдер только в ветках, где он реально нужен; для `extract-palette`/`analyze-function` либо реализовать, либо явно вывести `Unknown command`/`not implemented` (сейчас они не входят в switch и попадают в default).

### P2 — менее критичные замечания

#### P2-1. Граница заголовка ROM не соответствует читаемому полю region
- **Файлы/строки:** `src/tools/rom-parser-tool.ts:6` (`HEADER_END = 0x1b0`), `src/tools/rom-parser-tool.ts:57` (`region = ascii(0x1f0, 0x1f3)`).
- **Суть:** минимальная длина проверяется как `>= 0x1b0` (432), но region читается с `0x1f0–0x1f3` (496–499). Для файла длиной 432–495 байт region молча пустой, без предупреждения. Стандартный заголовок Genesis заканчивается на `0x1ff` (region на `0x1f0`, дальше padding/векторы).
- **Почему важно:** для реальных ROM это не мешает, но тесты и валидация «слишком маленького файла» имеют дыру; возможен ложно-успешный парсинг усечённого файла.
- **Фикс:** поднять `HEADER_END` до `0x200` (или `0x1f3` с явной проверкой/предупреждением об отсутствии region), добавить тест на файл длиной `0x1b0`/`0x1f0`.

#### P2-2. Тесты Dune не запускаются из-за неверного пути; README/конфиг ссылаются на другое имя ROM
- **Файлы/строки:** `tests/helpers/fixture-rom.ts:55`, `tests/rom-parser.test.ts:86`, `tests/disassembler.test.ts:53`, `workspace/games-configs/dune.json:4`, `README.md:171-191,277`.
- **Суть:** фактический ROM локально лежит как `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen`, а тесты и конфиг/README ожидают `workspace/roms/dune.gen` (и `romFile: "dune.gen"`). Поэтому dune-тесты и r2-dune-тест пропускаются даже при наличии файла; README-команды с `./workspace/roms/dune.gen` не совпадут с текущей раскладкой.
- **Почему важно:** заявления «протестировано на реальном ROM» (ROADMAP Этап 1) фактически не проверяются на хосте; Этап 2/3 будет сложно валидировать.
- **Фикс:** договориться об одном пути/имени (например, `workspace/roms/dune/gen` или `workspace/roms/dune.gen`), синхронизировать `DUNE_PATH`, `dune.json` и README; в Docker-тестах явно монтировать ROM с ожидаемым путём.

#### P2-3. Документация опережает реализацию
- **Файлы/строки:** `README.md:110-132,145-149,221-279`, `src/index.ts:62-81`, `package.json:11-17`, `src/types/index.ts:38-41`, `ROADMAP.md:3-16`.
- **Суть:** README описывает агентов `AssetHunterAgent`, `LogicAnalyzerAgent`, `ReverserTeamLead`, инструменты `TileDecoderTool`, `PaletteExtractorTool`, `SoundDriverDetectorTool`, `MidiConverterTool`, RAG и CLI-команды `extract-palette`/`analyze-function`, которых в коде нет (заглушки/unknown command). Указана поддержка Claude/Ollama, но `LLMConfig` ограничен `"openai"`. `knowledge/` содержит только 2 из 5 обещанных файлов, а в существующих файлах код-блоки экранированы как `\`\`\`` (например, `knowledge/genesis-memory-map.md:26`, `knowledge/m68k-instructions.md:44`) — Markdown-рендер сломан; в `genesis-memory-map.md:8` указано 64 KB Z80 RAM на `0xA00000–0xA0FFFF`, что противоречит `0xA00000–0xA01FFF` в таблице ниже (`:41-42`).
- **Почему важно:** вводит в заблуждение при планировании и будущем RAG; ошибки в knowledge попадут в контекст LLM.
- **Фикс:** пометить нереализованное как planned/roadmap, привести README к фактическому CLI, починить экранирование и проверить факты memory map, добавить недостающие docs при реализации этапов.

#### P2-4. `SharedContextManager` практически не используется
- **Файлы/строки:** `src/core/shared-context.ts:11-65`, `src/index.ts:46`, `src/agents/rom-inspector-agent.ts`.
- **Суть:** `sharedContext` только получает `romPath`; `RomInfo`, `currentGame`, `gameConfig`, `extractedAssets` никто не заполняет и не читает. Получение `getContext()` возвращает поверхностную копию (массив `extractedAssets` разделяемый, но это мелочь).
- **Почему важно:** ROADMAP Этапа 3 предполагает передачу данных от Inspector к AssetHunter (точка входа, ROM/RAM адреса); без реального использования контекста агенты придётся связывать заново.
- **Фикс:** после фикса P0-2 сохранять `RomInfo`/game config в `sharedContext` и использовать его в следующих агентах; добавить тесты.

#### P2-5. Docker/гигиена сборки
- **Файлы/строки:** `.gitignore:28` (игнорируется сам `.dockerignore`), `Dockerfile:1-36`, `docker-compose.yml:1-12`.
- **Суть:** `.dockerignore` отсутствует (он в `.gitignore`), поэтому в build context уходят `node_modules/`, `.git/`, `.env`, ROM-файлы; в образ они не COPY-ятся, но контекст передаётся демону. Контейнер работает от root (`node:24-slim`), `version: "3.8"` в compose устарел; `.git` в контейнере отсутствует (см. P0-3).
- **Почему важно:** гигиена сборки и защиты секретов/ROM, воспроизводимость окружения и работы `GitTool`.
- **Фикс:** создать реальный `.dockerignore` (node_modules, .git, .env, workspace/roms, dist, docs), убрать его из `.gitignore`, добавить не-root пользователя и решить вопрос с `.git` для коммитов.

## Корректность agent-цикла (`src/core/agent.ts` + `src/core/llm-provider.ts`)

Это критичный раздел для Этапа 2, разбор по шагам:

1. **Формат assistant-сообщения при tool calls (P0-1).**
   - `BaseAgent.run` (`agent.ts:35-41`) пушит `{ role: "assistant", content: response.content, toolCalls: response.toolCalls }` только если `response.content` непустой.
   - Далее `OpenAIProvider.chat` (`llm-provider.ts:39-43`) отправляет `messages` в SDK через `messages as OpenAI.ChatCompletionMessageParam[]`. Никакого преобразования `toolCalls -> tool_calls` нет: в OpenAI API поле называется `tool_calls`, а элементы имеют форму `{ id, type: "function", function: { name, arguments: JSON-string } }`. Текущее поле `toolCalls` с объектом `arguments` — невалидно.
   - Так как типичный ответ модели на первом шаге — `content: null/""` + `tool_calls`, условие `if (response.content)` ложно, assistant-сообщение вообще не попадает в историю. На следующей итерации в `messages` лежат `system`, `user`, затем `tool`-сообщения без предшествующего assistant с `tool_calls` — API вернёт ошибку.
   - **Что нужно:** всегда добавлять assistant-сообщение, если есть `content` или `toolCalls.length > 0`; сериализовать `toolCalls` в OpenAI-формат с `type: "function"` и `JSON.stringify(args)`; при отсутствии `tool_calls` не передавать поле; `content` при tool calls можно `null` или `""` (лучше `null`/опускать при наличии tool calls).

2. **Формат tool-сообщения.**
   - `agent.ts:51-55` пушит `{ role: "tool", content: ..., toolCallId: toolCall.id }`. OpenAI ждёт `tool_call_id` (snake_case) и `content: string`; текущее `toolCallId` не будет распознано.
   - **Что нужно:** маппинг в `tool_call_id`; контент всегда строка (`JSON.stringify` может вернуть `undefined` при `result.data === undefined` — предусмотреть fallback, например `""` или `"{}"`).

3. **Ведение истории между итерациями.**
   - `this.messages` сбрасывается в начале каждого `run()` (`agent.ts:22-25`) — для одной задачи это допустимо, но `getMessages()/clearHistory()` не используются; стоит зафиксировать в тестах, что история не перетекает между run, или осознанно поддержать мульти-тёрн.
   - При нескольких tool calls в одном ответе цикл `for` (`agent.ts:48-56`) выполняет их последовательно и добавляет все tool-сообщения — это правильно; важно, чтобы assistant-сообщение с полным массивом `tool_calls` было добавлено **до** tool-сообщений.
   - После `response.toolCalls` пустого массив/undefined цикл возвращает `response.content` (`agent.ts:43-46`); если `content` пустой — вернётся пустая строка, стоит логировать/обрабатывать `finishReason` (`length`/`content_filter`).
   - `executeTool` корректно перехватывает исключения инструментов и возвращает `{ success: false, error }`, но игнорирует `result.toolCallId` (инструменты возвращают `""`); лучше в `BaseAgent` проставлять `result.toolCallId = toolCall.id` для консистентности.
   - `maxIterations = 20` захардкожено; для отладки стоит вынести в опцию конструктора/конфиг.

4. **Парсинг аргументов tool call.**
   - `llm-provider.ts:53`: `JSON.parse(tc.function.arguments)` без `try/catch`. Невалидный/пустой JSON (например, `""` или обрезанный аргумент при `finish_reason: "length"`) бросает исключение и прерывает весь `run()`. Нужно обрабатывать ошибку: либо возвращать ошибку как tool-результат для конкретного `tool_call_id` (модель сможет исправиться), либо явно помечать `LLMResponse` полем ошибки.
   - `tool.parameters` передаются как JSON Schema (`llm-provider.ts:30-37`) — корректно; стоит убедиться, что у всех инструментов схемы валидны и не содержат `undefined`.

5. **Прочее в провайдере.**
   - `OpenAIProvider` жёстко привязан к OpenAI SDK и `provider: "openai"`; нет `baseURL` для OpenAI-совместимых (Ollama) и Anthropic, несмотря на README. Для Этапа 2 достаточно OpenAI, но конфиг стоит расширить/задокументировать.
   - `tools` передаётся в `create` всегда (`tools: openaiTools`); если массив пуст/undefined, лучше не передавать ключ вовсе.
   - Нет обработки `response.choices[0]` отсутствующего/пустого ответа.

**Итог по циклу:** до исправления P0-1 и устойчивого `JSON.parse` (P1-4) агенты с инструментами нельзя считать рабочими; после фикса нужны unit-тесты с фейковым LLM-провайдером, проверяющие точную последовательность сообщений.

## Пробелы тестов

Покрыто: `RomParserTool` на фикстуре (6 кейсов), `AssetExtractorTool`, валидация `DisassemblerTool`, `CommandPolicy` (r2/пути/payload), `WorkspaceTool` (write/read/escape).

Не покрыто:
- **Agent-цикл (`BaseAgent`)** — нет ни одного теста: последовательность `assistant(tool_calls) -> tool(tool_call_id)`, ответ без tool calls, несколько tool calls за итерацию, неизвестный инструмент, исключение в инструменте, превышение `maxIterations`, пустой `content` при tool calls.
- **`OpenAIProvider`** — маппинг `Message[] -> OpenAI messages`, преобразование tool definitions, валидный/невалидный JSON в `arguments`, отсутствие `choices`, отсутствие API-ключа.
- **`RomInspectorAgent` / детерминированный рендер `header.md`** — нет тестов на содержимое отчёта (название, copyright, region, ROM/RAM диапазоны, checksum stored/calculated, entry point/SSP, warnings), путь сохранения, обновление `sharedContext`.
- **`GitTool`** — нет тестов (commit/add/status/log/diff, ограничение путей, поведение при отсутствии `.git`, сообщение коммита с `-`/кавычками).
- **`CommandTool`** — нет тестов реального выполнения/таймаута/ошибок.
- **`CommandPolicy`** — нет негативных тестов на bare-relative пути (`.env`, `src`), Windows-абсолютные пути (`C:\...`), `node -e`, `find -exec`, `rm -rf src`, r2 payload с новой строкой/dot-командой/`-w`.
- **`RomParserTool`** — нет тестов на предупреждения (нечетный entry point, entry point >= размера, несовпадение romEnd, отсутствие SEGA), на файл длиной между `0x1b0` и `0x1f3` (region), на region в целом; dune-тест фактически пропущен из-за неверного пути.
- **`WorkspaceTool`** — нет тестов на `mkdir`, `list`, `delete`, symlink-escape, запись в `roms`/`games-configs`.
- **`SharedContextManager` и `MessageBus`** — нет тестов.
- **Интеграция CLI `inspect`** — нет smoke/e2e-теста с фикстурой ROM (выходной `header.md`), в том числе в Docker.
- **Docker/r2 интеграция** — 3 теста пропущены на хосте; нет отдельного прогона в CI/Docker, подтверждающего зелёный typecheck/test/build внутри образа.

## Готовность к Этапу 2 (RomInspectorAgent → header.md): блокеры

1. **Блокер P0-1:** agent-цикл отправляет в OpenAI несовместимый формат сообщений — `RomInspectorAgent` не сможет корректно выполнить tool-calling (минимум один вызов `parse_rom_header` + сохранение). Без фикса agent.ts/llm-provider.ts этап 2 не работает.
2. **Блокер P0-2:** отсутствует детерминированный рендер отчёта и гарантия записи `workspace/extracted/<game>/header.md`; текущий промпт перекладывает числа/путь на LLM, что нарушает конвенцию AGENTS.md и делает результат невоспроизводимым.
3. **Блокер P0-3:** коммит результата не работает: `workspace/extracted/` в `.gitignore`, а в Docker нет `.git`; `GitTool` коммитит всё дерево при запуске на хосте.
4. **Блокер P1-4 (для надёжности):** падение на невалидном JSON аргументов tool call и неинформативная ошибка без API-ключа; нужно до прогонов Этапа 2.
5. **Блокер инфраструктуры P2-2:** путь к Dune ROM не совпадает с тестами/конфигом/README — реальный ROM не участвует в тестах; для Этапа 2 стоит синхронизировать путь и прогнать `inspect` на реальном ROM.

Не блокеры, но желательно закрыть сразу: P1-3 (защита `workspace/roms`), P1-1 (обходы политики), P2-4 (использование `sharedContext`).

## План на Этап 2 (≤7 шагов) и оценка трудоёмкости

1. **Исправить agent-цикл и провайдер (P0-1, P1-4).** Явный маппинг `Message[] -> OpenAI ChatCompletionMessageParam`, всегда добавлять assistant при tool calls, snake_case поля, безопасный `JSON.parse` аргументов, тесты с fake LLM. *~0.5 дня.*
2. **Добавить детерминированный рендерер `renderHeaderMarkdown(info: RomInfo, meta?)` (P0-2).** Чистая функция без LLM, тесты на все поля/предупреждения/hex-форматирование, включая невалидную чексумму и регион. *~0.5 дня.*
3. **Перестроить RomInspectorAgent/inspect под детерминированный поток (P0-2, P2-4).** Вызвать парсер, отрендерить отчёт, записать `workspace/extracted/<game>/header.md` через `WorkspaceTool`, обновить `sharedContext` (`romInfo`, `currentGame`, `gameConfig`); LLM оставить только для опционального комментария или убрать из критического пути; `<game>` определять детерминированно (конфиг/`slug` из имени ROM). *~0.5 дня.*
4. **Исправить границы ROM и тестовые данные (P2-1, P2-2).** `HEADER_END`/region, синхронизировать путь Dune ROM с `tests/helpers/fixture-rom.ts`, `dune.json`, README; добавить тесты на region/усечённый заголовок. *~0.25 дня.*
5. **Починить Git-стратегию результатов (P0-3, P1-2).** Коммитить только `workspace/extracted/<game>` (или явные файлы), решить вопрос `.gitignore`/`--force`, обработать отсутствие `.git` в контейнере, описать в README/Docker. *~0.5 дня.*
6. **Закрыть дыры безопасности workspace/command-policy (P1-1, P1-3) и добавить негативные тесты.** Запрет записи/удаления в `roms`/`games-configs`, проверка symlink/realpath, валидация bare/Windows путей, ужесточение whitelist (`node`, `find`, `rm`, `git`, r2 payload). *~0.5–1 день.*
7. **Интеграционная проверка Этапа 2.** `npm test`, `npm run typecheck`, `npm run build`; smoke-тест `inspect` на фикстуре и реальном `dune` ROM (host и Docker), сделать коммит `step 2: ...`. *~0.25–0.5 дня.*

**Оценка трудоёмкости:**
- **Этап 2:** ~2–3 рабочих дня (ROADMAP закладывает 1 день — нереалистично с учётом P0-1/P0-2/P0-3 и тестов; при жёстком фокусе только на `header.md` и без хардненинга P1 — ~1.5–2 дня).
- **Этап 3 (первая победа — графика Dune):** ~4–6 рабочих дней вместо заявленных 3. Состав: `PaletteExtractorTool` + `TileDecoderTool` (PNG через `pngjs`) с тестами на фикстуре (~1–1.5 дня), `AssetHunterAgent` с промптом/итеративным поиском VDP/адресов (~1.5–2 дня), интеграция `Inspector -> AssetHunter -> TileDecoder` и автокоммит (~0.5–1 день), отладка на реальном ROM Dune с неопределённостью форматов/сжатия и валидацией результата (~1–1.5 дня). Основные риски: недетерминизм LLM при поиске тайлов/палитры, отсутствие проверенного адреса заглавного экрана (в `dune.json` указаны предположительные адреса `0x1A0000` для графики и палитры одновременно) и неготовность Git/безопасности из Этапа 2.

## Статус выполнения (2026-12-16)

- **P0-1:** исправлен OpenAI-маппинг (`tool_calls`/`tool_call_id`), assistant добавляется при пустом content с tool calls, история сбрасывается между `run()`, добавлены `maxIterations` и тесты agent-цикла.
- **P0-2:** добавлен детерминированный `renderHeaderMarkdown` (`src/core/report-renderer.ts`); `RomInspectorAgent` без LLM парсит ROM, пишет `workspace/extracted/<game>/header.md`, обновляет `sharedContext`; `<game>` определяется из `games-configs` или slug.
- **P0-3 / P1-2:** `GitTool` коммитит только явные пути внутри `workspace/extracted`, `.gitignore` пропускает `header.md`/JSON, отсутствие `.git` даёт понятную ошибку, Docker-монтирование `.git` задокументировано; добавлены тесты `GitTool`.
- **P1-1:** `CommandPolicy` проверяет bare-relative и Windows-пути, убран `node`, ограничены `git`-подкоманды/флаги, `find`, `rm/mv/cp/mkdir`, r2 payload (`\n`, `.`, `-w`), `grep -f/--file`, `xxd` (запись только в `extracted`), `wc --files0-from`; добавлены негативные тесты.
- **P1-3:** `WorkspaceTool` ограничивает запись/удаление зоной `extracted`, чтение — `extracted`/`roms`, проверяет `realpath` против symlink-escape; `AssetExtractorTool` также проверяет `realpath` outputPath; добавлены тесты.
- **P1-4 / P1-5:** безопасный `parseToolArguments`, проверка API-ключа, `baseURL`, пустой `tools` не передаётся, обработка пустого ответа; CLI валидирует команду до запуска, `extract-palette`/`analyze-function` явно `not implemented`, лишние npm-скрипты удалены.
- **P2-1:** `HEADER_END = 0x200`, предупреждение о пустом region, тесты усечённого заголовка и предупреждений.
- **P2-2:** путь Dune ROM синхронизирован в `fixture-rom.ts`, `dune.json`, README; Dune-парсер проходит в тестах.
- **P2-3:** README приведён к фактическому состоянию (planned/implemented), исправлены code fences и Z80 RAM в `knowledge/`, `package.json` очищен от нереализованных скриптов.
- **P2-4:** `SharedContextManager` используется агентом и покрыт тестами; добавлены тесты `MessageBus`.
- **P2-5:** добавлен `.dockerignore`, Dockerfile работает от `node`, compose без `version`; Dockerfile исправлен под Debian bookworm (пакет `radare2` отсутствует в apt — устанавливается официальный `.deb` radare2 6.2.6 из GitHub releases; `hexdump`/`xxd`/`file` ставятся из bookworm-пакетов `bsdextrautils`/`xxd`/`file`).
- **Пробелы тестов:** добавлены тесты `BaseAgent`, `OpenAIProvider`, `renderHeaderMarkdown`, `RomInspectorAgent`, `GitTool`, `CommandTool` (реальное выполнение, ошибки, таймаут), `WorkspaceTool`, `AssetExtractorTool`, `CommandPolicy`, `RomParserTool`, `SharedContextManager`, `MessageBus`, CLI smoke `inspect`; Dune-тест парсера теперь запускается. В Docker пройдены все 92 теста, включая r2-дизассемблирование фикстуры и Dune ROM; на хосте без radare2 пропущены 2 r2-теста.
