# Карта кода/данных без конфига (Этап 10.1)

`services/extractor/src/core/code-map.ts` строит детерминированную карту ROM без `games-configs/<game>.json`:
разбирает таблицу векторов 68000, обходит достижимый код от точек входа, находит прямые/косвенные вызовы,
jump-таблицы и ссылки на данные, оценивает границы функций и предлагает кандидатов имён с доказательствами.
Дополнительно покрытие расширяется fuzz-входами через встроенный эмулятор (`collectCodeCoverage`).

## CLI

```bash
node dist/index.js code-map <rom-path> [output-path] \
  [--no-fuzz] [--iterations n] [--frames n] [--seed n] \
  [--max-steps n] [--max-functions n] [--region ntsc|pal]
```

- `output-path` (по умолчанию `extracted/<slug-rom-файла>/analysis/code_map.json`) — только внутри `workspace/extracted/` (path-guard + symlink realpath).
- `--no-fuzz` — только статическая карта; fuzz-прогоны отключены.
- `--iterations` 1..64 (по умолчанию 6), `--frames` 1..120 (по умолчанию 8), `--seed` 0..4294967295, `--max-steps` 1..5000000 (по умолчанию 250000), `--region ntsc|pal`.
- ROM читается только из `workspace/` (`resolveExistingInsideWorkspace`); формат вывода — JSON (`code-map` v1), валидируется `codeMapReportSchema`/`validateCodeMap`/`parseCodeMapJson`.

Примеры:

```bash
node dist/index.js code-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js code-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/code_map.json --iterations 4 --frames 8 --seed 12345 --max-steps 500000
node dist/index.js code-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/code_map.json --no-fuzz
```

## API

```ts
import {
  analyzeRomCodeMap,
  validateCodeMap,
  parseCodeMap,
  parseCodeMapJson,
  computeCodeMapHash,
  CodeMapValidationError,
} from "@ai-gen-reverser/extractor/core/code-map.js";

const report = analyzeRomCodeMap(romBytes, {
  maxFunctions: 2048,
  maxInstructions: 200_000,
  maxInstructionsPerFunction: 20_000,
  maxJumpTableEntries: 128,
  fuzz: { iterations: 6, frames: 8, seed: 0x5eed1234, maxStepsPerRun: 250_000, region: "ntsc" },
});
```

Отчёт (`CodeMapReport`, `format: "code-map"`, `schemaVersion: 1`):

- `rom { size, sha256 }`; `config` (лимиты обхода и параметры fuzz).
- `vectors[]` — все 32 вектора MC68000 (`initialSSP`, `resetPC`, `busError`, ..., `interruptLevel7`) с адресом и признаком кодовой цели.
- `entryPoints[]` — точки входа и источник (`vector`/`call`/`jump-table`/`fuzz`), номер вектора/метка.
- `functions[]` — границы функции (`address..endAddress`), число инструкций, источники входа, прямые вызовы (`jsr`/`bsr`/tail `jmp`), косвенные вызовы с распознанными целями, сайты jump-таблиц, `nameCandidates[] { name, confidence, evidence[] }`, `reachedByFuzz`/`fuzzHitInstructions`.
- `directCalls[]`, `indirectCalls[]`, `unresolvedTargets[]` — рёбра вызовов и неразрешённые цели.
- `jumpTables[]` — адрес таблицы, размер записи (2/4), интерпретация (`signed16-relative` с базой или `absolute32`), записи и цели.
- `dataReferences[]` — абсолютные/PC-relative ссылки с регионом (`rom`/`ram`/`io`/`other`) и именем порта (`controller1Data`, `vdpControlStatus`, ...).
- `dataRegions[]` — диапазоны jump-таблиц и referenced-data в ROM (вне кода функций).
- `coverage` — счётчики функций/инструкций/вызовов/таблиц/ссылок и fuzz-покрытия.
- `fuzz` — `enabled`, параметры, сводки прогонов (`idle`, `fuzz-N`), уникальные исполненные адреса и найденные точки входа.
- `warnings[]` — срабатывания лимитов, недекодируемые адреса и т.п.

## Как работает

1. **Векторы.** Читаются 32 big-endian вектора из `0x000..0x07F`; кодовыми целями считаются чётные адреса `0x200 <= addr < rom.length` (вектор 0 — SSP, не код).
2. **Декодер инструкции.** Лёгкий детерминированный декодер 68000 вычисляет длину инструкции, EA-расширения, класс управления (`bra`/`bcc`/`dbcc`/`bsr`/`jsr`/`jmp`/`rts`/`rte`/`rtr`/`stop`/`trap`/`illegal`) и ссылки на абсолютные/PC-relative адреса. Это не полный дизассемблер: мнемоника используется для эвристик имён и вызовов.
3. **Границы функций.** От каждой точки входа обходятся блоки по fallthrough/ветвям; прямые `JSR`/`BSR` создают отдельные функции и рёбра вызовов, `JMP` на внешнюю/непосещённую цель — tail-вызов, локальные переходы остаются в функции. `RTS`/`RTE`/`RTR`/`STOP`/`TRAP`/`ILLEGAL` завершают блок. Лимиты (`maxFunctions`, `maxInstructions`, `maxInstructionsPerFunction`) дают warning.
4. **Jump-таблицы.** `LEA`/`MOVEA #imm` отслеживают константы `An`; индексированные чтения с PC-relative базой или `An`-константой разбираются как таблицы 16-битных знаковых смещений (база: адрес таблицы/PC/начало функции) или 32-битных абсолютных адресов. Нулевые/`0xFFFF` записи и невалидные цели останавливают таблицу; цели таблицы обходятся как блоки/функции.
5. **Косвенные вызовы.** `JSR/JMP (An)` и `d16(An)` разрешаются по константе `An` или найденным целям таблицы, прочитанной ранее в `An`; иначе остаются в `indirectCalls` с пустыми `resolvedTargets`.
6. **Кандидаты имён.** Детерминированные эвристики с evidence: `resetEntry` (вектор 1), `vblankInterruptHandler`/`hblankInterruptHandler` (вектора 30/28), `readControllerInput` (порты `0xA10000..1F`), `waitForVBlank` (опрос `0xC00004` в цикле), `dispatchJumpTable`, `mainLoop`, `calculateValue`/`structAccessRoutine`; fallback `sub_<addr>`.
7. **Fuzz-покрытие.** Серия детерминированных входов (idle `0x7f` + PRNG-паттерны кнопок с фиксированным seed) исполняется через `runM68kEmulator` в `exceptionMode:"vector"` с `collectCodeCoverage: true` (уникальные адреса + hits). Адреса вне уже известных диапазонов функций становятся точками входа `source:"fuzz"`, после чего статический обход повторяется. Это ловит динамические косвенные переходы (например, загрузка указателя из памяти/таблицы).

## Ограничения

- Статический обход — эвристика по инструкциям/векторам, а не доказательство достижимости: векторы/ветви в данные или неиспользуемые обрывки кода могут дать ложные функции; сам код в RAM/вне ROM статически не разбирается.
- Значения jump-таблиц определяются эвристически (проверка правдоподобия цели декодером); таблицы с нестандартным форматом, косвенными индексами или не-кодовыми значениями могут не распознаться/дать ложные цели.
- Константы `An` отслеживаются только по `LEA`/`MOVEA #imm` в линейном потоке; произвольные вычисления адресов и изменения регистров через память не моделируются.
- Fuzz-входы — только 3-кнопочный байт контроллера 1 (`0..5` биты) и фиксированное число кадров/шагов; ветви, требующие других условий (6-кнопочный протокол, длинная загрузка, конкретные даты/SRAM), могут не покрыться. Fuzz выполняется встроенным эмулятором с приближёнными тактами/звуком; покрытие ограничено лимитом уникальных адресов (200 000).
- Отчёт не заменяет `logic/program.json` или `RemakeLogicRuntime`: он даёт карту кандидатов для последующих этапов (10.2–10.6). Результаты пишутся только в `workspace/extracted/` и не коммитятся; ROM/ассеты в тестах синтетические.
