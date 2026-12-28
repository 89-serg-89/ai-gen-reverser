# Очередь «обработать всё» (`process-queue`, Этап 15.1)

`services/extractor/src/core/process-queue.ts` + контракт `packages/contracts/src/process-queue.ts`
обрабатывают все ROM из `workspace/roms/` (и/или явные `--rom`) одной командой `process-all`:
кэш по хэшу ROM, параллельность, продолжаемость после прерывания и два режима —
«только точная копия» (`exact`) и «с ремейком» (`remake`).

## CLI

```bash
node dist/index.js process-all [--mode exact|remake] [--jobs n] \
  [--no-scan] [--rom <path>]... [--force] [--dry-run] \
  [--output <path>] [--cache <path>]
```

- `--mode exact` — только точная копия: для каждого ROM запускается
  `recompile <rom> --link --output extracted/<game>/core` в дочернем процессе CLI; выходы —
  файлы `extracted/<game>/core/` (полный перечень — в разделе «Кэш по хэшу»).
- `--mode remake` (по умолчанию) — с ремейком: запускается `extract-all <rom>`; выходы —
  файлы `core/` и `extracted/<game>/remake/pack.json` с манифестами (полный перечень — там же).
- Входы: по умолчанию рекурсивно сканируется `workspace/roms/` (`*.gen|bin|md|smd`,
  регистронезависимо, без symlink-детей, порядок — по кодовым точкам имён, не `localeCompare`;
  сам `workspace/roms` не может быть symlink/джанкшеном); `--rom <path>` добавляет явный файл
  (относительно cwd или абсолютный, обязан быть внутри `workspace/` после `realpath`);
  `--no-scan` отключает сканирование `workspace/roms/`.
  Файлы больше 32 МиБ и пустые не читаются, а попадают в отчёт как `failed` (`loadError`).
- `--jobs <n>` — размер пула параллельных задач (`1..16`, по умолчанию
  `min(4, max(1, CPU-1))`). Каждая задача — отдельный дочерний процесс CLI, поэтому
  глобальный `sharedContext` и логи не конфликтуют между ROM.
- `--dry-run` — не запускать задачи: попадания в кэш помечаются `cached`, остальные — `pending`.
- `--force` — игнорировать кэш (перезапустить все задачи, даже с валидными выходами).
- Выходы: `--output` (по умолчанию `extracted/queue/report.json`) и `--cache`
  (по умолчанию `extracted/queue/cache.json`); только внутри `workspace/extracted/`, `.json`,
  не symlink, не один и тот же файл. Код возврата 1 при `failed > 0`, а также при
  `pending > 0` вне `--dry-run` (в `--dry-run` ошибки загрузки/конфликты `failed` тоже дают 1),
  0 иначе; ошибки опций/путей — 1.

## Игра (`extracted/<game>/`)

`game` определяется так же, как `RomInspectorAgent` (общий модуль
`services/extractor/src/core/game-identity.ts`): совпадение `romFile` в `workspace/games-configs/*.json`
(конфиги читаются в детерминированном порядке имён) → `slugifyGameName(config.id)`, иначе
имя из заголовка ROM (`0x120..0x150`, затем `0x150..0x180`) или имя файла без расширения.
Одинаковое содержимое (один хэш) в одном режиме обрабатывается один раз: первая запись
получает `done`, остальные — `duplicate` (или все `cached` при попадании в кэш). Разные ROM
с одним `game` — конфликт каталога: первый по порядку входа обрабатывается, остальные
помечаются `failed` (`game id collision`), чтобы параллельная запись не портила выходы.

## Кэш по хэшу и продолжаемость

- Ключ кэша: `SHA-256("process-queue:v<PROCESS_QUEUE_PIPELINE_VERSION>:<mode>:<game>:<romSha256>")`
  (`processQueueCacheKey(romSha256, mode, game, pipelineVersion?)`), т.е. одинаковые байты ROM
  в том же режиме переиспользуют результат независимо от имени файла. В шапке кэша хранится
  `pipelineVersion`: при несовпадении с текущей версией старый кэш не роняет запуск, а
  игнорируется с предупреждением в stderr и перезаписывается новым состоянием.
- Кэшируются только успешные задачи (`done`/`cached`); запись содержит `game` и `outputs`.
  `outputs` — перечень ключевых артефактов: для `exact` — все файлы `core/`
  (`exact-core.json`, `linked-core.json`, `program.linked.{json,ts,wasm,rom}`), для `remake` —
  они же плюс `remake/pack.json`, `manifest.json`, `lifted/lifted-program.json`,
  `gameplay/generated-rules.json`, `analysis/mutability_markup.json`. Попадание используется,
  только если `isCacheOutputValid` подтвердил существование всех перечисленных файлов
  (обычные файлы внутри `workspace/extracted/`, без symlink), совпадение `rom.sha256` из
  `core/linked-core.json` и `files.romImage.sha256` из `core/exact-core.json` с хэшем записи,
  когерентность `exact-core.json` ↔ `linked-core.json` (`linkedCore.contentHash`), а для
  `remake` — ещё и `pack.game`, и всех ассетов, объявленных в `remake/pack.json`
  (`remake/<asset.path>`).
- `failed` (ошибка задачи, `loadError`, конфликт) не кэшируется и повторяется при следующем
  запуске; при провале/прерывании старая запись кэша для этого ключа удаляется.
- После каждой завершённой задачи `onProgress` получает снимок `{report, cache}`; CLI пишет
  кэш и отчёт по отдельности атомарно (temp-файл с `randomUUID` в том же каталоге + `rename`),
  поэтому каждый файл не бывает частично записан. Между двумя `rename` возможна авария:
  кэш может оказаться новее отчёта (обратное маловероятно); повторный запуск опирается на
  кэш и перезаписывает отчёт. Повторный запуск берёт завершённые из кэша (`cached`) и
  дорабатывает оставшиеся.
- `SIGINT`/`SIGTERM`: `AbortController` останавливает планирование новых задач, дочерние
  процессы получают `kill`, незавершённые записи остаются `pending` (не `failed`), отчёт и
  кэш сохраняются; повторный запуск продолжает с них.
- Лимит кэша — `PROCESS_QUEUE_MAX_ENTRIES` записей; `records` строго отсортированы по
  `cacheKey` без дублей.

## Контракт `process-queue` v1

`packages/contracts/src/process-queue.ts` (браузерно-безопасно, только zod + `content-hash`):

- Отчёт `process-queue`: `schemaVersion: 1`, `format: "process-queue"`,
  `source {engine: "ai-gen-reverser", version}`, `config {mode, jobs, force, dryRun}`,
  `entries[]`, `summary {total, done, cached, duplicate, failed, pending}`.
- Запись отчёта: `id` (путь ROM относительно workspace, POSIX), `mode`, `cacheKey`,
  `rom {size, sha256}`, `game | null`, `status: done|cached|duplicate|failed|pending`,
  `error | null`, `outputs[]` (пути вида `extracted/<game>/...`).
- Инварианты валидатора: уникальные `id`; `mode` = `config.mode`; `cacheKey` совпадает с
  `processQueueCacheKey(rom.sha256, mode, game)` при известном `game`; успешные записи имеют
  `game`, непустые уникальные `outputs` под `extracted/<game>/` и без `error`; `failed` имеет
  `error` без `outputs`; `pending` без `error`/`outputs`; `summary` точно пересчитывается.
  Для `loadError` — `rom {size: 0, sha256: "0"*64}`, `game: null`.
- Кэш `process-queue-cache`: `source`, `pipelineVersion`, `records[] {cacheKey, romSha256, mode, game, outputs}`
  (та же проверка ключа/префикса выходов с учётом `pipelineVersion`, сортировка и уникальность `cacheKey`).
- API: `processQueueCacheKey`, `createEmptyProcessQueueCache`, `validateProcessQueueReport`,
  `parseProcessQueueReportJson`, `stringifyProcessQueueReport`,
  `validateProcessQueueCache`, `parseProcessQueueCacheJson`, `stringifyProcessQueueCache`,
  `summarizeProcessQueueEntries`, `ProcessQueueValidationError`.

## API движка

```ts
import { discoverProcessQueueInputs, runProcessQueue } from "@ai-gen-reverser/extractor/core/process-queue.js";

const inputs = await discoverProcessQueueInputs({ workspaceRoot, scan: true, romPaths: [] });
const { report, cache } = await runProcessQueue(
  { mode: "exact", jobs: 2, force: false, dryRun: false, entries: inputs, cache: previousCache, signal },
  { resolveGame, runTask, isCacheOutputValid, onProgress },
);
```

Движок не запускает процессы и не пишет файлы сам: `resolveGame(entry)` даёт slug игры,
`runTask(entry, {mode, cacheKey, game, input, signal})` возвращает `{game, outputs}`,
`isCacheOutputValid(record)` проверяет выходы кэша, `onProgress({report, cache})` сохраняет
состояние. Движок детерминированно группирует записи по `cacheKey`, запускает пул из `jobs`
воркеров, агрегирует ошибки в `error` (до 1024 символов) и в конце валидирует отчёт и кэш.
`ProcessQueueError` — ошибки опций/входа/конфликтов.

## Тесты и границы

- `tests/process-queue.test.ts`: контракт (ключ/валидатор/сортировка кэша/`pipelineVersion`),
  движок (параллельность ≤ `jobs`, дедупликация, кэш и `--force`, протухшие выходы, ошибки без
  кэширования и ретрай, `dry-run`, `AbortSignal` + продолжение из кэша, коллизия `game`,
  `loadError`, кэш другой версии конвейера игнорируется, негативные опции/небезопасные `id`),
  `game-identity` (7-битное ASCII заголовка как в `RomParserTool`), обход `workspace/roms` и
  явные `--rom`, CLI `process-all` в режиме `exact` (первый прогон, кэш, инвалидация удалённого
  выхода ядра, `--dry-run --force`, старый кэш с предупреждением, пользовательские
  `--output`/`--cache`, совпадение путей, не-`.json`/каталог/битый кэш, пустой workspace,
  path-guard, неизвестная опция) и `remake` (`skipIf` без r2: `extract-all`, отдельный ключ
  кэша от `exact`, инвалидация удалённого артефакта).
- Модуль движка — `services/extractor/src/core/`, контракт — `packages/contracts/src/`;
  Node-builtins только в Extractor, контракт браузерно-безопасен; `tests/boundaries.test.ts`
  контролирует граф импортов.

## Ограничения

- `exact` создаёт только артефакты точного ядра (`core/`), без ассетов/разметки/Remake Pack
  и веб-сборки; `remake` запускает `extract-all` (без `build-remake` — веб-сборка отдельно).
- Параллельные запуски `process-all` на один workspace не блокируются (нет lock-файла):
  атомарность отдельной записи есть, но два процесса могут перезаписать кэш/выходы друг друга.
- Ключ кэша не включает содержимое `games-configs`/исходников конвейера, кроме версии
  `PROCESS_QUEUE_PIPELINE_VERSION`: после правки конфига игры или логики извлечения нужен
  `--force` (или поднять версию конвейера; старый кэш тогда будет проигнорирован с
  предупреждением).
- `jobs` не влияет на результат (порядок записей отчёта — порядок входа, независимо от
  завершения задач) и ограничивает число одновременно работающих дочерних процессов; при этом
  `discoverProcessQueueInputs` читает байты всех найденных ROM в память до запуска задач,
  независимо от `jobs`.
- `remake/base/**` (базовые ассеты и `base.json`) не входит в проверку кэша: ручное удаление
  этих файлов после успешного прогона не инвалидирует запись (TD-106).
