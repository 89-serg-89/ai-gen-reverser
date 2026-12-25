# Разметка изменяемости (`mutability-markup` v1, Этап 13.1)

`services/extractor/src/core/mutability-markup.ts` строит детерминированный отчёт
`mutability-markup` v1: имена сущностей/функций, привязки адресов памяти
(игрок, камера, HP, инвентарь, счёт, таймер, ввод, состояние), события и точки-хуки.
Источники — ручной `GameConfig`/`gameplay.json`, `code-map` и трассы встроенного
эмпирического M68k-эмулятора; для неразобранных игр функции и RAM-адреса выводятся по
трассам без конфига.

## CLI

```bash
node dist/index.js mutability-markup <rom-path> [output-path] \
  [--game-config <path>] [--gameplay <path>] [--id <id>] [--name <name>] \
  [--no-trace] [--iterations n] [--frames n] [--seed n] [--max-steps n] \
  [--max-trace-records n] [--region ntsc|pal] \
  [--max-functions n] [--max-bindings n] [--max-events n] [--max-hooks n]
```

- ROM, `--game-config`, `--gameplay` — только из `workspace/` (`resolveExistingInsideWorkspace`);
  `output-path` — только внутри `workspace/extracted/` (path-guard + symlink realpath).
- По умолчанию `output-path` = `workspace/extracted/<slug-rom>/analysis/mutability_markup.json`.
- Трасса по умолчанию включена: `iterations=2`, `frames=4`, `seed=0x5eed1234`,
  `max-steps=120000`, `max-trace-records=20000`, `region=ntsc`.
- `--no-trace` отключает эмулятор (только конфиг + статическая `code-map`); несовместим с
  `--iterations/--frames/--seed/--max-steps/--max-trace-records/--region`.
- Лимиты: `max-functions=256`, `max-bindings=128`, `max-events=64`, `max-hooks=64`.

Примеры:

```bash
node dist/index.js mutability-markup "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js mutability-markup "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/mutability_markup.json \
  --game-config workspace/games-configs/dune.json \
  --gameplay extracted/dune/gameplay/gameplay.json
```

`extract-all` автоматически пишет `extracted/<game>/analysis/mutability_markup.json`
(конфиг из `shared-context`, `gameplay.json` — если есть) до экспорта пака.
`export-remake-pack`/`build-remake` читают этот файл (если он есть) и переносят его
`markup` в `Base Pack.markup` (`buildBasePackFromRemakePack(..., { markupExtras })`),
не заменяя открытую логику/точное ядро: совпавшие по ID/адресу функции обогащаются
метаданными (`source`/`confidence`/`evidence`/`description`), сохраняя
`implementation: "open"` и `openLogicId`, а неизвестные функции добавляются как
`unresolved`.

## API

```ts
import {
  analyzeRomMutabilityMarkup,
  validateMutabilityMarkupReport,
  parseMutabilityMarkupReport,
  parseMutabilityMarkupReportJson,
  stringifyMutabilityMarkupReport,
  computeMutabilityMarkupHash,
  MutabilityMarkupValidationError,
} from "@ai-gen-reverser/extractor/core/mutability-markup.js";

const report = analyzeRomMutabilityMarkup(romBytes, {
  id: "dune",
  config: gameConfigObject,     // опционально: knownAddresses/logic/gameplay
  gameplay: gameplayAsset,      // опционально: extracted/<game>/gameplay/gameplay.json
  trace: { iterations: 2, frames: 4, seed: 0x5eed1234, maxStepsPerRun: 120_000 },
  limits: { maxFunctions: 256, maxBindings: 128, maxEvents: 64, maxHooks: 64 },
});
```

Отчёт синхронный и детерминированный (без времени/случайности). Контракт схемы —
`packages/contracts/src/mutability-markup.ts` (браузерно-безопасный zod):
`validateMutabilityMarkupReport` → `{ success, report } | { success: false, errors }`,
`parse*` бросают `MutabilityMarkupValidationError`,
`computeMutabilityMarkupHash` — SHA-256 канонического JSON.
`sealBasePackMarkup(draft)` (`packages/contracts/src/base-pack.ts`) заполняет
`contentHash` элементов разметки для вставки в Base Pack.

## Формат отчёта (`format: "mutability-markup"`, `schemaVersion: 1`)

- `source { engine, version }`, `game?`, `rom { size, sha256 }`;
- `mode`: `configured` (есть данные конфига/gameplay, без трассы), `trace` (только трасса),
  `mixed` (конфиг + трасса), `static` (без трассы и без признанного конфига);
- `config { trace { enabled, iterations, frames, seed, maxStepsPerRun, region, maxMemoryRecords },
  limits { maxFunctions, maxBindings, maxEvents, maxHooks } }`;
- `markup` — черновик разметки Base Pack (без `contentHash`):
  - `entities[]`: `id` (`entity:<slug>`), `name?`, `kind` (`player|enemy|neutral|projectile|item|world|other`),
    `gameplayType?`, `spriteId?`, `address?`, `fields[]`, `source`, `confidence`, `evidence[]`;
  - `functions[]`: `id` (`function:<key>` для конфига или `function:0xXXXXXX` для карты кода),
    `key`, `name`, `address`, `endAddress?`, `implementation: "unresolved"`,
    `description?`, `source`, `confidence`, `evidence[]`;
  - `bindings[]`: `id` (`memory:<slug>`/`memory:0xXXXXXX`), `name?`, `kind: "memory"`,
    `role` (`player|camera|hp|inventory|score|timer|input|state|other`),
    `address`, `endAddress?`, `sizeBytes?` (≤65536), `access` (`read|write|read-write`),
    `description?`, `source`, `confidence`, `evidence[]`;
  - `events[]`: `id` (`event:input`, `event:frame`, `event:frame-loop`, `event:vblank`, …),
    `name`, `kind` (`input|frame|interrupt|entity|phase|audio|memory|other`),
    `targetId?`, `address?`, `description?`, `source`, `confidence`, `evidence[]`;
  - `hooks[]`: `id` (`hook:<point>`), `name`, `point` (только точки `MOD_HOOK_REGISTRY`),
    `kind` (`before|after`), `targetId?`, `eventId?`, `address?`, `description?`,
    `source`, `confidence`, `evidence[]`;
- `sources { config {...}, codeMap {...}, trace { ..., runs[] { id, frames, steps, cycles,
  stopReason, ramReads, ramWrites, uniqueRamAddresses, executedInstructions, truncated } } }`;
- `summary` — счётчики (`entities/functions/namedFunctions/traceReachedFunctions/bindings/
  memoryBindings/events/hooks/traceMemoryAddresses/truncatedTraceRuns`), согласованные схемой;
- `warnings[]` — срабатывания лимитов/усечение трассы/невалидные поля конфига.

Схема проверяет уникальность ID, границы адресов (`endAddress >= address`), ссылки
`binding.targetId/sourceId`, `event.targetId`, `hook.targetId/eventId` внутри отчёта и
согласованность `summary`/`sources.trace.runs`.

## Как работает

1. **Конфиг/gameplay.** `knownAddresses` → привязки `kind: "memory"` с ролью из имени
   (`player|camera|hp|inventory|score|timer|input|state|other`); `logic.functions` → функции
   (`function:<key>`, source `config`); `logic.data.tables` → привязки с адресом/размером
   (`access: "read"`); `logic.data.constants` (значения в work RAM `0xFF0000..0xFFFFFF`) →
   привязки; `logic.data.entryPoints` → события (`input/frame/frame-loop/...`); `gameplay`
   (конфиг и `gameplay.json`) → сущности с kind по фракции/имени, таблицы/константы/entryPoints.
2. **Карта кода.** `analyzeRomCodeMap` (с fuzz-параметрами трассы, если трасса включена)
   обогащает функции конфига `endAddress`/evidence и добавляет функции с именованными
   кандидатами или достигнутые fuzz-покрытием (`source: "trace"`). Лучшее имя выбирается по
   confidence, семантические кандидаты (`readControllerInput`, `waitForVBlank`) приоритетнее
   `resetEntry`/`hblank|vblankInterruptHandler`, fallback — `sub_<addr>`.
3. **Трасса RAM.** На fuzz-входах (idle + PRNG-кнопки, как в `code-map`) запускается
   `runM68kEmulator` с `memoryTrace` по work RAM (`includeReads`/`includeWrites`,
   `includeInstructionAddress`, `collectCodeCoverage`). Окно стека `[initialSSP - 0x800, initialSSP]`
   исключается. Адреса группируются в связные кластеры не длиннее 64 байт; `access`
   определяется по чтениям/записям, сайты инструкций сопоставляются функциям карты кода.
   Роль кластера берётся из имён/описаний функций-сайтов, иначе `state`.
   Привязки конфига поглощают пересекающиеся кластеры (evidence/access/размер дополняются).
4. **События.** Сигналы: entryPoints конфига/gameplay, имена функций-кандидатов
   (`readControllerInput`, `waitForVBlank`, `mainLoop`/`runGameSessionLoop`), ссылки кода на
   порты `controller1..3Data`, VBlank-вектор 30 (`interruptLevel6`). Канонические ID:
   `event:input`, `event:frame`, `event:frame-loop`, `event:vblank`; прочие entryPoints —
   `event:<slug>`.
5. **Точки-хуки.** Из событий и сущностей создаются только точки белого списка
   `MOD_HOOK_REGISTRY` (`input:before`, `frame:before/after`, `entity:spawn`,
   `entity:damage:before/after`, `entity:defeated`, `phase:enter`) с
   `eventId`/`targetId` на событие/функцию/сущность; `kind` — из реестра (запрещённый
   `replace` не создаётся).

## Ограничения

- Роли памяти и имена — эвристики/evidence, а не доказанная семантика: конфиг имеет
  приоритет; для неразобранных игр роль определяется по именам функций-сайтов, иначе
  `state`, поэтому «игрок/камера/HP/инвентарь» без конфига достоверно не гарантируются.
- Трасса ограничена числом записей (`maxRecords`) и шагами; циклы очистки/копирования RAM
  могут переполнить след и скрыть более поздние обращения; стек исключён окном от initial
  SSP (глубина > `0x800` может потеряться).
- Функции и события с `source: "trace"`/`"code"` — кандидаты по карте кода; вектор 28
  (HBlank) не считается событием без явного имени/ссылки (часто совпадает с reset).
- Трассовые привязки режутся на кластеры ≤64 байт; большие буферы/таблицы без конфига
  представлены фрагментами, `sizeBytes`/`endAddress` — наблюдаемый диапазон, а не
  гарантированный размер структуры.
- `markup` в отчёте — черновик без `contentHash`; в Base Pack он попадает через
  `sealBasePackMarkup`/`exportRemakePack`, где ID-ссылки перенаправляются на фактические
  ID функций открытой логики/ядра (по ID или адресу).
- Отчёт — локальные производные данные в `workspace/extracted/`; ROM-пути и байты ROM в
  отчёт не пишутся (только размер и SHA-256).
