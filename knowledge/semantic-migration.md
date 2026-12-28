# «Удушающая» миграция подсистем с проверкой по точному ядру (Этап 14.2)

Модули:

- `packages/contracts/src/subsystem-migration.ts` — браузерно-безопасный контракт отчёта `subsystem-migration` v1 (zod): `MIGRATION_ORDER`, `subsystemMigrationSchema`, `migrationStageSchema`, `migrationStageVerificationSchema`, `migrationDivergenceSchema`, `migrationSummarySchema`, `parseSubsystemMigration`/`parseSubsystemMigrationJson`/`validateSubsystemMigration`/`stringifySubsystemMigration`/`computeSubsystemMigrationHash`, `SubsystemMigrationValidationError`.
- `services/extractor/src/core/subsystem-migration.ts` — движок: `migrateSubsystems(options)`, `digestM68kHleRun(result)`, `summarizeMigrationRun(digest)`, `compareMigrationRuns(expected, actual)`, `SubsystemMigrationError`.

## Идея

Миграция идёт фиксированными шагами в порядке **`input → movement → ai → combat → hud → menu → map`** (подсистемы `audio`/`video`/`system`/`other` на этом этапе остаются в точном ядре и считаются в `summary.functionsOutsideOrder`).

1. **Эталон.** Точное ядро (`emitM68kCoreWasm` по `m68k-linked-program` + `runM68kHle` на HLE-модели Genesis) прогоняется на детерминированном сценарии: `frames` кадров (по умолчанию 60), регион `ntsc|pal`, маски ввода по кадрам, опциональный захват PCM, фиксированный `maxSteps`. Снимаются SHA-256 каждого VDP-кадра (RGBA + метаданные), SHA-256 RAM после каждого кадра, финальные регистры/такты/шаги/остановка, счётчики и SHA-256 последовательностей доставки прерываний/исключений (в отчёт входят только счётчики; хеши последовательностей — внутренний контракт дайджеста движка) и (при `audio`) PCM.
2. **Очередь подсистем.** Для очередной подсистемы берутся её функции из `lifted-program` (отсортированы по `entryAddress`). Пустые подсистемы помечаются `empty` и не останавливают очередь.
3. **Замена.** Функции активного набора (уже закреплённые подсистемы + текущая) исполняются **пошаговыми TS-функциями**, сгенерированными из IR связанной программы тем же эмиттером семантики (`M68kTsBodyEmitter`, `M68K_TS_RUNTIME_HELPERS`), что и точный TS-бэкенд; каждая функция — `switch (state.pc & 0xffffff)` с `state.steps++`, bus-refresh, `state.pc = next` и телом инструкции (включая проверки `indirect-bounds` из `linked.indirectSites`). По адресу инструкции (`Map<pc, функция+подсистема>`) вызов перехватывается обёрткой над точным WASM-ядром: если `pc` принадлежит мигрированной функции, шаг делает сгенерированная функция; иначе — точное ядро. Прерывания/таймеры/ошибки адреса/`M68kCoreFault` остаются на пошаговом контуре `runM68kHle`, поэтому семантика сохраняется на уровне инструкций.
4. **Сверка.** Прогон с заменой сравнивается с эталоном: остановка/кадры → VDP-кадры по кадрам → RAM по кадрам → PCM → шаги/такты → регистры → прерывания/исключения. Первое расхождение попадает в `verification.divergence` (`kind`: `halt|frame|ram|audio|state`, `frame?`, `detail`, `expected?`, `actual?`).
5. **Закрепление.** Подсистема становится `migrated`, только если расхождений нет **и** каждая её функция исполнилась хотя бы раз (`coverage.missingFunctionIds` пуст; отключается `--skip-coverage`). Иначе статус `failed`, причина — в `reason`; следующие **непустые** подсистемы получают `pending` с `reason: "blocked by failed subsystem '<id>'"` и не исполняются, а подсистемы без функций остаются `empty`. В следующих шагах активный набор накапливается: проверяется уже вся мигрированная часть.

## CLI

```bash
node dist/index.js migrate-subsystems <rom-path> [lifted-path] \
  [--linked <path>] [--output <path>] [--id <id>] \
  [--frames n] [--region ntsc|pal] [--input-masks <path>] [--audio] \
  [--max-steps n] [--no-ram-discovery] [--fallback] [--skip-coverage]
```

- `lifted-path` по умолчанию `workspace/extracted/<slug>/lifted/lifted-program.json` (его пишут `lift-ir`/`extract-all`); `--linked` — готовый `m68k-linked-program` JSON, иначе ROM линкуется (`--no-ram-discovery` → `discoverRamCode:false`). `contentHash` связанной программы обязан совпадать с `lifted.source.linkedHash`, а размер/SHA-256 ROM — с `lifted.rom` (иначе ошибка).
- Входы ROM/lifted/linked/`--input-masks` — только из `workspace/`; выход (`--output`, по умолчанию `workspace/extracted/<game>/lifted/subsystem-migration.json`) — только внутри `workspace/extracted/` и с расширением `.json` (path-guard). `--input-masks` — JSON-массив 12-битных масок (`0..0xfff`) по кадрам; отсутствующие кадры = 0 (предупреждение при несовпадении длины).
- Код возврата: 0 — отчёт построен (стадии могут быть `failed`/`pending`/`empty`), 1 — ошибка входа/линковки/записи. `--fallback` включает запасную динамическую интерпретацию (по умолчанию выключена); `--audio` включает захват/сравнение PCM sample-based HLE-модели. После `failed` непустые подсистемы помечаются `pending`, пустые — `empty`.

## Формат отчёта (`format: "subsystem-migration"`, `schemaVersion: 1`)

- `game?`; `rom { size, sha256 }`; `liftedProgramHash`; `linkedHash`; `verification { frames, region, inputMasksSha256, audio, fallback, requireCoverage }`;
- `order` — всегда `["input","movement","ai","combat","hud","menu","map"]`; `stages[]` — ровно 7 в этом порядке:
  - `order`, `subsystem`, `status` (`migrated|failed|pending|empty`), `functions[]` (`id`, `key`, `name`, `entryAddress`, `hexAddress`, `instructionCount`, `liftedSourceSha256`, `steppedSourceSha256`, сортировка по адресу);
  - `verification?` (у `migrated`/`failed` при состоявшемся прогоне): `matches`, `expected`/`actual` — сводки прогона (`frames`, `steps`, `cycles`, `stopReason`, `halted`, `finalFrameSha256`, `framesDigestSha256`, `finalRamSha256`, `ramDigestSha256`, `finalStateSha256`, `audioSha256`), `divergence?`, `coverage { functions, exercisedFunctions, missingFunctionIds[], executedInstructions }`;
  - `error?` (прогон с заменой упал), `reason?` (причина `failed`/`pending`/`empty`);
- `summary`: `subsystems`, `migrated`, `failed`, `pending`, `empty`, `functionsTotal`, `functionsMigrated`, `functionsFailed`, `functionsPending`, `functionsOutsideOrder`, `verifiedFrames`; `warnings[]`; `contentHash` (SHA-256 канонического JSON без `contentHash`).

Схема проверяет порядок стадий/подсистем, уникальность ID/имён/адресов функций, сортировку, согласованность статусов и наличия `verification`/`error`, покрытие (`exercisedFunctions + missingFunctionIds.length === functions`, только функции стадии), детерминированность `divergence` (присутствует тогда и только тогда, когда `matches=false`), отсутствие миграции после `failed`, сводку и `contentHash`.

## Ограничения

- Проверка идёт в Extractor на HLE-модели Genesis (`runM68kHle`); браузерный Runtime/`NativeCoreSession` в 14.2 ещё исполняет только точное ядро — перенос мигрированных подсистем в браузерный рантайм и в сборку относится к следующим шагам.
- Пошаговые мигрированные функции — это сгенерированный из IR код той же семантики, а не высокоуровневый восстановленный игровой код (читаемые функции 14.1 остаются для чтения/дальнейшей миграции). Шаг генерируется детерминированно и исполняется через `typescript.transpileModule` в Node (осознанная runtime-зависимость `typescript` у Extractor, лениво загружается `createRequire` только при миграции; в браузер не попадает). Сгенерированный модуль исполняется в изолированном `node:vm`-контексте (`runInNewContext`, таймаут 5 с, `codeGeneration: { strings:false, wasm:false }`), а в исходник попадают только валидированные числа/перечисления (адрес, `kind`), без текста инструкций/строк из JSON — недоверенные данные не становятся кодом.
- Сравнение строгое (побайтово по дайджестам кадров/RAM, регистрам, тактам, PCM), поэтому любая неточность эмиссии/таймингов сразу даёт `failed`; для игр с `fallback`/неподдержанными инструкциями эталон может остановиться раньше или потребовать `--fallback`.
- Статус `failed` по покрытию означает, что функцию подсистемы не вызвал выбранный сценарий (кадры/ввод); помогает увеличить `--frames`/задать ввод или `--skip-coverage`.
- Отчёт содержит только хеши/метаданные/причины (без байтов ROM и без путей к файлам) и пишется в gitignored `workspace/extracted/`.
