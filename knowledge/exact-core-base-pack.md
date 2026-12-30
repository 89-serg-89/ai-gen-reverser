# Точное ядро в Base Pack и карта функций диспетчера (Этап 11.5)

Артефакт «точное ядро» (`exact-core` v1) переносится из `workspace/extracted/<game>/core/` в неизменяемую Base Pack (`remake/base/base.json` + `remake/base/assets/core/...`) локально: `workspace/extracted/` в `.gitignore`, байты производных ROM/ядра в git не попадают. Base Pack получает компактный манифест с картой скомпилированных функций и ссылками на файлы `linked-core`, а `markup.functions` — реализации для диспетчера (`native` / `open` / `override`).

## Модули

- `packages/contracts/src/exact-core.ts` — браузерно-безопасная zod-схема `exact-core` v1 (`EXACT_CORE_SCHEMA_VERSION = 1`, `format: "exact-core"`, `generator: "ai-gen-reverser/exact-core"`, `generatorVersion: "0.1.0"`), `parseExactCoreArtifact`/`parseExactCoreArtifactJson`/`validateExactCoreArtifact`, `computeExactCoreHash`, `stringifyExactCoreArtifact`, `isSafeExactCoreFilePath`, `ExactCoreValidationError`.
- `packages/contracts/src/base-pack.ts` — расширены `BuildBasePackOptions` (`extraAssets`, `core` с автослиянием карты функций), валидация связи `core.functions` ↔ `markup.functions` (разрешены `native`, `open`, `override`), `resolveBasePackFunctionMap` (детерминированная карта функций для диспетчера). В `remakeAssetSchema` добавлен kind `core` для base-only артефактов.
- `services/extractor/src/core/exact-core.ts` — `buildExactCoreArtifact(compiled)` над результатом `compileLinkedCore`: карта функций, ссылки/размеры/SHA-256 файлов `linked-core.json`, `program.linked.{json,ts,wasm}`, `contentHash`.
- `src/index.ts` — `writeLinkedCoreAot` (`recompile --link`, `extract-all`) дополнительно пишет `exact-core.json` рядом с `linked-core.json` и `program.linked.*`.
- `services/builder/src/remake-export.ts` — при экспорте Base Pack читает `extracted/<game>/core/exact-core.json`, проверяет схему/размеры/SHA-256/symlink-границы всех файлов, копирует `exact-core.json` и 4 файла ядра в `remake/base/assets/core/`, добавляет их в `base.assets` (base-only, без `remake.assets`) и заполняет `core` (`mode: "recompiled"`, `artifact: "assets/core/exact-core.json"`, `functions[]`, `memory.ramBytes = 65536`, `warnings`); повреждённый/неполный артефакт пропускается с предупреждением `core.exactCore: ...`. Этап 12.4 расширил поток: при наличии `files.romImage` копируется `program.linked.rom` (`assets/core/program.linked.rom`), а в `scenes[]` добавляется сцена `kind: "native"` с `native.artifact = "assets/core/exact-core.json"` (управляется `GameConfig.remake.native`, см. `knowledge/native-scenes.md`).
- `services/builder/src/remake-assemble.ts` — base-only ассеты (например, файлы точного ядра) проверяются на наличие/безопасность в каталоге базы, но не попадают в `RemakePack` v1 и его ассеты.

## Формат `exact-core` v1

```jsonc
{
  "schemaVersion": 1,
  "format": "exact-core",
  "generator": "ai-gen-reverser/exact-core",
  "generatorVersion": "0.1.0",
  "entryAddress": 512,
  "linkedCore": {
    "contentHash": "<linked-core contentHash>",
    "linkedHash": "<m68k-linked-program contentHash>",
    "manifest": { "file": "linked-core.json", "bytes": 12067, "sha256": "..." }
  },
  "files": {
    "linkedIr": { "file": "program.linked.json", "bytes": 15458208, "sha256": "..." },
    "typescript": { "file": "program.linked.ts", "bytes": 9369279, "sha256": "..." },
    "wasm": { "file": "program.linked.wasm", "bytes": 2873375, "sha256": "..." }
  },
  "counts": {
    "functions": 789, "instructions": 32054, "codeRegions": 352,
    "jumpTables": 63, "indirectSites": 61, "dataSegments": 279, "ramFunctions": 0
  },
  "functions": [
    {
      "id": "function:0x000ec0",
      "name": "sub_0ec0",
      "entryAddress": 3776,
      "endAddress": 3908,
      "region": "rom",             // "rom" | "ram"
      "instructionCount": 14,
      "implementation": "native"   // "native" | "interpretive" | "fallback"
    }
  ],
  "warnings": [],
  "contentHash": "<sha256 канонического JSON без contentHash>"
}
```

Проверки: безопасные уникальные относительные пути файлов, положительные размеры, `sha256`/`contentHash`, `entryAddress`/адреса функций чётные в 24-битном пространстве, `region` соответствует `entryAddress >= 0xE00000`, функции отсортированы по уникальному `entryAddress`, `id` уникальны, `endAddress >= entryAddress`, `counts.functions`/`counts.ramFunctions`/`instructions >= functions` согласованы.

## Base Pack: `core` и карта функций

- Base Pack `assets[]` дополнительно содержит base-only ассеты `assets/core/{exact-core.json,linked-core.json,program.linked.json,program.linked.ts,program.linked.wasm}` (`kind: "core"`, `mediaType` json/text/octet-stream, `bytes`, `sha256`, стабильный `id`, `contentHash`). В `base.remake.assets[]` и итоговом `RemakePack` их нет.
- `core.mode = "recompiled"`, `core.artifact = "assets/core/exact-core.json"`, `core.functions[]` заполняется из `exact-core.functions` (адреса нормализуются к `0xXXXXXX`, `implementation` — `native|interpretive|fallback` как свойство самого точного ядра). В `markup.functions[]` новый core-функция получает реализацию диспетчера `native` (вызов точного ядра; конкретный режим ядра отдаётся в `resolveBasePackFunctionMap` как `coreImplementation`).
- `markup.functions[]` — карта реализаций для диспетчера (автослияние выполняется для default markup; при явном `options.markup` карта передаётся как есть):
  - если функция ядра совпадает по адресу входа с открытой логикой из `remake.logic.functions`, сохраняются её стабильный ID/имя/ключ и `implementation: "open"` + `openLogicId`; запись в `core.functions[]` получает тот же ID (реализация `native` в ядре);
  - остальные функции ядра добавляются как `implementation: "native"` с уникальными `id`/`key` (ID функции ядра, иначе `function:0x...`), отсортированными адресами;
  - `resolveBasePackFunctionMap(pack)` возвращает массив `{ id, key, name, address, endAddress?, implementation, openLogicId?, openLogicAsset?, coreImplementation?, coreArtifact? }`, отсортированный по адресу и ID.
- `openLogic.functions[]` остаётся для открытых функций; при отсутствии `exact-core.json` (старые извлечения/синтетическая фикстура) Base Pack строится как раньше (`core.mode: "none"`).
- Этап 17.5: политика диспетчера `native/open/override` вынесена в `resolveFunctionDispatchPlan` (`function-dispatch` v1, `knowledge/function-dispatch.md`): `native` — только локальный оракул (`local-oracle`), в публикуемой `remake-project`-сборке все игровые функции обязаны быть `open` (override — только поверх open), `native`/`unresolved` отклоняют сборку.

## CLI-поток

1. `recompile <rom> --link [--output <dir>]` или `extract-all <rom>` — пишут `extracted/<game>/core/{exact-core.json,linked-core.json,program.linked.*}`.
2. `export-remake-pack <game>` / `build-remake <game>` (в `extract-all` вызывается автоматически) — переносят точное ядро в `remake/base/assets/core/` и карту функций в `base.json`.
3. Переизвлечение пересчитывает `base.contentHash` и перебазирует дефолтный `project.json` как раньше; `Project`-слои не меняют base-only ассеты ядра.

## Тесты и ограничения 11.5

- `tests/exact-core.test.ts`: сборка/валидация `exact-core` v1 и подмена `contentHash`/пути/дубль функций; слияние core-функций с открытой логикой, `resolveBasePackFunctionMap`, `validateBasePack`; экспорт `exact-core` в Base Pack (base-only файлы, отсутствие в `RemakePack`, сборка `assembleRemakePack`, персистентная карта); повреждённый `exact-core` (несовпадение SHA-256 wasm) пропускается с предупреждением.
- Локальная проверка Dune (`workspace/roms/dune/...`, не в git): после 12.6 `linked-core` — 789 функций/32054 инструкции/352 codeRegions/63 jump-таблицы/61 косвенный сайт/279 сегментов данных (было 777/31342/333/62/55/273 в 11.5); Base Pack при переэкспорте содержит `core.functions` по числу функций ядра, 3 из них с `implementation: "open"` (`readJoystickInput`, `waitForVBlank`, `runGameSessionLoop`), остальные `native`. `equivalence` на 60 кадрах idle: кадры 60/60, RAM 1/1, аудио `equal` по метрикам (см. `knowledge/m68k-equivalence.md`); T4 на Dune закрыта в 12.6 с оговоркой о приближённой sample-based модели звука и `M68kState`-тактах. Исторические цифры 11.5 (777 функций, 59/60 кадров, RAM 1/2) оставлены в `docs/history.md`.
- `files.romImage?` (этап 12.4) — образ ROM `program.linked.rom` для HLE-памяти браузерной точной копии; пишется `writeLinkedCoreAot` при переданном ROM и переносится в Base Pack base-only ассетом (см. `knowledge/native-scenes.md`). `buildExactCoreArtifact(compiled, { rom })` возвращает `romImage`; старые артефакты без него валидны.
- Браузерный Runtime исполняет точное ядро в режиме точной копии (`NativeCoreSession` + `loadNativeCoreWasm` поверх перенесённой в Runtime HLE-системы, 12.4); диспетчер/открытая логика браузерного Runtime — следующие шаги этапа 12+.
- Ограничения линкера/`exact-core` наследуются из 11.2–11.4: эвристики jump-таблиц/A-регистров, авто-векторы `TRAP #n` вне 0..31, 24-битные адреса, fallback для нестатических случаев; `exact-core` хранит только скомпилированные функции (fallback-путь динамический и в карту не входит).
