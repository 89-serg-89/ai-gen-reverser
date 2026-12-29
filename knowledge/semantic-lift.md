# Автоаннотация и подъём M68k IR в читаемый TS (Этап 14.1)

Модули `services/extractor/src/core/`:

- `ir-lift.ts` — `liftM68kProgram(rom, options)` / `stringifyLiftedProgram`: связывает ROM (или берёт готовую `m68k-linked-program`), детерминированно размечает функции (имена, подсистемы, порты, память, данные, вызовы) и собирает отчёт `lifted-program` v1 + TS-модули по подсистемам.
- `ir-lift-ts.ts` — генерация читаемого TypeScript из IR функций: `runtime.ts` с общими типами/хелперами точной семантики, `<subsystem>.ts` с функциями подсистемы, `index.ts`.
- Контракт — `packages/contracts/src/lifted-program.ts` (браузерно-безопасный zod): `liftedProgramSchema`, `parse*`/`validateLiftedProgram`/`stringifyLiftedProgram`, `computeLiftedProgramHash`, `LiftedProgramValidationError`.

LLM на этом этапе не используется: всё детерминированно, повторный запуск на том же входе даёт побайтно тот же отчёт/файлы. ROM-пути и байты ROM в отчёт не пишутся (только размер/SHA-256).

## CLI

```bash
node dist/index.js lift-ir <rom-path> [output-path] \
  [--game-config <path>] [--gameplay <path>] [--markup <path>] \
  [--code-map <path>] [--linked <path>] [--id <id>] \
  [--max-functions n] [--no-ram-discovery]
```

- ROM/JSON-входы — только из `workspace/` (`resolveExistingInsideWorkspace`); `output-path` — только внутри `workspace/extracted/` (path-guard + symlink), по умолчанию `workspace/extracted/<slug>/lifted/lifted-program.json`.
- Рядом с JSON пишутся `runtime.ts`, `<subsystem>.ts` (только непустые подсистемы) и `index.ts`; имена файлов проверяются на выход из каталога.
- `--markup <path>` принимает отчёт `mutability-markup` v1 (используется его `markup`) или `BasePack.markup`; `--code-map` — отчёт `code-map` v1 (кандидаты имён); `--game-config` — `GameConfig` (`knownAddresses`/`logic.functions`/`logic.data.tables`/`constants`); `--gameplay` — `gameplay.json` (таблицы с адресами).
- `--linked <path>` — готовый `m68k-linked-program` JSON (иначе ROM линкуется с `discoverRamCode` по умолчанию; `--no-ram-discovery` отключает RAM-прогон линкера).
- `extract-all` автоматически пишет `workspace/extracted/<game>/lifted/lifted-program.json` и TS-файлы (использует уже связанное ядро, конфиг/gameplay и разметку изменяемости).

## Формат отчёта (`format: "lifted-program"`, `schemaVersion: 1`)

- `game?`, `rom { size, sha256 }`, `source { linkedHash, entryAddress, functionCount, instructionCount, dataSegments }`;
- `sources { codeMap, markup, config, gameplay }` — какие входы применены;
- `subsystems[]`: `id` (`input|movement|ai|combat|hud|menu|map|audio|video|system|other`), `title`, `file`, `functionIds`, `evidence[]`; порядок фиксирован списком подсистем;
- `functions[]` (сортированы по `entryAddress`): `id` (`function:0xXXXXXX`), `key` (id связанной функции), `name` (уникальный TS-идентификатор), `originalName`, `entryAddress`/`endAddress`/`hexAddress`/`hexEndAddress`, `region`, `instructionCount`, `subsystem`, `subsystemConfidence` (`high|medium|low`), `subsystemEvidence[]`, `signature`, `description?`, `annotations[]` (`address`/`hexAddress`/`kind`: `call|branch|memory|port|data|constant|subsystem|comment`/`text`/`evidence?`), `calls[]` (`instructionAddress`, `targetAddress`, `targetId`, `targetName`, `kind`: `call|tail|indirect`), `source`, `sourceSha256`, `lineCount`, `warnings[]`;
- `files[]`: `path`, `kind` (`runtime|subsystem|index`), `content`, `bytes`, `sha256`;
- `summary`: `functions`, `subsystems`, `annotatedFunctions`, `annotations`, `instructions`, `liftedLines`, `unresolvedCalls`, `warnings`; `warnings[]`; `contentHash` (SHA-256 канонического JSON без `contentHash`).

Схема проверяет уникальность ID/имён/адресов/путей, сортировку/границы функций, соответствие `subsystems[].functionIds` функциям подсистемы, хеши/размеры файлов и `sourceSha256`, согласованность `summary` с содержимым и `contentHash`.

## Автоаннотация и подсистемы

- **Имена:** приоритет `markup` > `config` > `code-map` > имя линкера (`sub_XXXX`); имя приводится к валидному TS-идентификатору, коллизии разрешаются суффиксом `_2`, `_3`, … в порядке адресов.
- **Порты/память/данные:** абсолютные/PC-relative EA и «похожие на адрес» immediate значения сопоставляются с картой Genesis: `0xA10000..0xA1001F` (контроллеры 1/2/3), `0xC00000..0xC0001F` (VDP data/control-status/HV), `0xA04000..0xA04003`/`0x4000..0x4003` (YM2612), `0x7F11` (PSG), Z80-окно/банк/управление, work RAM (`0xFF0000..0xFFFFFF` и зеркала) с привязками `markup`/конфига (роль+имя; `logic.data.tables` — диапазон `address + count * entrySize`, `gameplay.tables` — `id` и `address + entrySize * count`), сегменты данных `m68k-linked-program`. `logic.data.constants` трактуются как адресные привязки (как в `knownAddresses`), поэтому для констант-значений возможны ложные привязки в пределах ROM/RAM.
- **Вызовы:** прямые `BSR`/`JSR`/`JMP` разрешаются в функции линкера (точный старт или покрывающий диапазон минимальной длины); динамические `JMP` (без статической цели, в т.ч. `jmp (aN)`) — `kind: "indirect"` с `targetAddress`/`targetId`/`targetName: null` (как косвенные вызовы); для вызовов/переходов между функциями добавляются аннотации `call`/`branch`. В `calls[]` и аннотации `call` попадают только инструкции внутри диапазона `[entryAddress, endAddress)` функции: достижимые CFG-блоки вне диапазона (например, обратный переход в общий хвост) входят в тело/исходник, но их вызовы в метаданные не пишутся — этого требует контракт `lifted-program` (`instructionAddress` внутри диапазона).
- **Подсистема:** сумма баллов по ключевым словам имени/описания, портам/памяти (`input`/`movement`/`ai`/`combat`/`hud`/`menu`/`map`/`audio`/`video`/`system`), событиям разметки (`input/frame/phase/...`) и распространению по графу вызовов (3 итерации, детерминированно); без признаков — `other`/`low`. `high` при score >= 4, `medium` >= 2; evidence ограничен 16 строками на функцию.

## Подъём в читаемый TS

- Каждая функция — отдельная `export function <name>(memory: M68kCoreMemory, state: M68kCoreState): void` с шапкой (id/адрес/подсистема/уверенность/evidence/описание) и комментариями `// 0xADDR: <asm> // <аннотации>` перед инструкциями.
- Семантика инструкций/флагов/EA/тактов повторно использует эмиттер точного TS-бэкенда (`M68kCoreState`, хелперы `_readMem`/`_writeMem`/`_setAddFlags`/…, общие для `runtime.ts`), но без общего `switch(pc)`: базовые блоки, циклы (`loop_0x...: while (true) { ... continue ... }`) и подписанные переходы (`goto_0x...: { ... break ... }`) при ламинарных интервалах CFG; при пересекающихся интервалах функция получает локальный диспетчер по `state.pc` (тот же способ, что в точном TS-бэкенде). В структурированных функциях `state.pc`/`state.steps` не обновляются на каждой не-управляющей инструкции (это читаемый IR-уровень, а не замена точному ядру).
- `runtime.ts` экспортирует типы `M68kCoreMemory`/`M68kCoreState` и хелперы; `<subsystem>.ts` импортирует их из `./runtime.js`; `index.ts` реэкспортирует runtime и подсистемы.
- Генерируемый TS валиден для `typescript.transpileModule`; модуль `runtime.ts` + функция могут исполняться как обычный TS после сборки (проверяется тестом `tests/lifted-program.test.ts`).

## Ограничения

- Имена/роли/подсистемы — эвристики с evidence, а не доказанная семантика; приоритет у конфига/разметки, для неразобранных ROM без конфига классификация опирается на порты/ключевые слова/граф вызовов.
- Подъём сохраняет регистровую модель M68k (`state.d/a/sr/cycles`), а не восстанавливает высокоуровневые типы/структуры: это читаемый IR-уровень для последующей миграции (14.2+), а не готовый игровой код.
- Косвенные вызовы/переходы и jump-таблицы не разрешаются в конкретные функции (остаются `indirect`/`tail` с `targetId: null` и попадают в `unresolvedCalls`); `call`-граф для классификации использует только разрешённые прямые цели.
- Блоки с пересекающимися интервалами CFG переводятся в локальный `switch(state.pc)` вместо структурированных конструкций; внешние переходы (`JSR`/`JMP`/`RTS`) завершают функцию (`return`), а не вызывают целевую функцию напрямую.
- В отчёт не входят ROM-байты/пути; отчёт и TS — локальные производные данные в `workspace/extracted/` (не коммитить).
