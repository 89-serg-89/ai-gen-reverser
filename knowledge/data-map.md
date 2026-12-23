# Карта данных, текстов и правил без конфига (Этап 10.3)

`services/extractor/src/core/data-map.ts` строит детерминированный отчёт `data-map` v1 из ROM **без `games-configs`**:
кандидаты таблиц данных, ASCII-текстов и правил (констант инструкций) с `evidence` по каждому кандидату.

Опора — закономерности чтения памяти:
- статические ссылки/индексные обращения из карты кода (`analyzeRomCodeMap`, Этап 10.1);
- трасса чтений ROM встроенного M68k-эмулятора на серии детерминированных fuzz-входов
  (`runM68kEmulator` + расширения `memoryTrace`: `addressRanges`, `includeInstructionAddress`);
- повторная проверка содержимого ROM (декодирование элементов таблиц, ASCII-строк, pointer-целей).

## CLI

```bash
node dist/index.js data-map <rom-path> [output-path] \
  [--no-fuzz] [--iterations n] [--frames n] [--seed n] [--max-steps n] \
  [--max-tables n] [--max-texts n] [--max-rules n] [--min-text-length n] \
  [--region ntsc|pal]
```

- `output-path` (по умолчанию `extracted/<slug-rom-файла>/analysis/data_map.json`) — только внутри
  `workspace/extracted/` (path-guard + symlink realpath), формат вывода JSON (`.json`).
- ROM читается только из `workspace/` (`resolveExistingInsideWorkspace`).
- `--no-fuzz` — без эмулятора (только статические ссылки/индексные обращения, статическая оценка
  границ таблиц, ASCII-строки и правила по статическим ссылкам); не сочетается с fuzz-опциями
  (`--iterations`/`--frames`/`--seed`/`--max-steps`/`--region`).
- `--iterations` 1..32 (по умолчанию 2), `--frames` 1..120 (по умолчанию 4),
  `--seed` 0..4294967295 (по умолчанию `0x5eed1234`), `--max-steps` 1..5000000 (по умолчанию 120000),
  `--region ntsc|pal`.
- `--max-tables` 1..1024 (по умолчанию 128), `--max-texts` 1..2048 (128),
  `--max-rules` 1..2048 (128), `--min-text-length` 1..64 (4).
- Отчёт валидируется `dataMapReportSchema`/`validateDataMapReport`/`parseDataMapReportJson`.

Примеры:

```bash
node dist/index.js data-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js data-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/data_map.json --iterations 1 --frames 4
node dist/index.js data-map "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" \
  extracted/dune/analysis/data_map_static.json --no-fuzz
```

## API

```ts
import {
  analyzeRomDataMap,
  validateDataMapReport,
  parseDataMapReport,
  parseDataMapReportJson,
  stringifyDataMapReport,
  computeDataMapHash,
  DataMapValidationError,
} from "@ai-gen-reverser/extractor/core/data-map.js";

const report = analyzeRomDataMap(romBytes, {
  maxTables: 128,
  maxTexts: 128,
  maxRules: 128,
  minTextLength: 4,
  maxTableSpanBytes: 4096,
  maxStaticTableElements: 16,
  fuzz: {
    iterations: 2,
    frames: 4,
    seed: 0x5eed1234,
    maxStepsPerRun: 120_000,
    region: "ntsc",
    maxMemoryRecords: 20_000,
  },
});
```

Отчёт (`DataMapReport`, `schemaVersion: 1`, `format: "data-map"`):

- `source`, `rom { size, sha256 }`, `config` (лимиты и параметры fuzz).
- `codeMap { functionCount, dataReferenceCount, jumpTableCount }` — сводка использованной карты кода.
- `summary` — счётчики таблиц по ролям, текстов, правил, runtime-чтений/сайтов/адресов,
  количества правил с memory-context, ссылочных текстов, усечённых fuzz-прогонов.
- `tables[]` — кандидаты таблиц:
  - `id` (`table_0x<ADDR>`), `address`/`hexAddress`, `endAddress`/`hexEndAddress`, `byteLength`;
  - `elementSize` (1/2/4), `elementCount`, `recordStride`, `role`
    (`data-table`/`record-table`/`pointer-table`/`lookup-table`), `encoding` (`u8`/`u16be`/`u32be`);
  - `valuesPreview[] { index, address, unsigned, signed }` (первые до 8 элементов),
    `valueStats { min, max, distinct, zeroCount, inRomPointerCount }`;
  - `readPattern { runtimeReads, distinctAddresses, accessSizes, observedStride, readSites }`;
  - `references[]` (`static-ref`/`indexed-access`/`runtime-read` с `instructionAddress`, `functionKey`,
    `targetAddress`, `scale`, `accessSize`, `readCount`, `evidence`);
  - `evidence[]` (непустой у каждого кандидата), `confidence` (`high`/`medium`/`low`).
- `texts[]` — ASCII-строки:
  - `id` (`text_0x<ADDR>`), `address`, `byteLength`, `rawLength`, `encoding: "ascii"`, `text`,
    `nullTerminated`, `runtimeReads`;
  - `references[]` (`static-ref`/`runtime-read`/`table-pointer`, у `table-pointer` — `tableId`);
  - `evidence[]`, `confidence`.
- `rules[]` — кандидаты правил (немедленные константы инструкций):
  - `id` (`rule_0x<VAL>_<SIZE>`), `value`, `signedValue`, `hexValue`, `size`,
    `role` (`threshold`/`mask`/`modifier`/`constant`);
  - `occurrenceCount`, `readContextCount`, `functionCount`;
  - `occurrences[] { functionKey, instructionAddress, mnemonic, role, size, value, signedValue,
    memoryContext: "runtime-read"|"static-ref"|"none", pairedInstructionAddress, evidence[] }`;
  - `evidence[]`, `confidence`.
- `fuzz { enabled, iterations, frames, seed, maxStepsPerRun, region, maxMemoryRecords, runs[], romReads,
  uniqueRomReadAddresses, readSites }`; `runs[]` содержит `id` (`idle`/`fuzz-N`), `steps`, `cycles`,
  `stopReason`, `romReads`, `uniqueRomReadAddresses`, `readSites`, `truncated`.
- `warnings[]` — срабатывания лимитов/усечения трассы.

`dataMapReportSchema` (zod `.strict()`) дополнительно проверяет инварианты: уникальные `id`, границы
таблиц/текстов в ROM, `byteLength`, `occurrenceCount`/`functionCount`/`readContextCount`, совпадение
`summary` с массивами и `fuzz.runs`, согласованность `signedValue`. `computeDataMapHash` — SHA-256
канонического JSON.

## Как работает

1. **Статическая база.** `analyzeRomCodeMap(rom, { fuzz: false })` даёт функции, ссылки на данные
   (ROM/RAM/IO) и jump-таблицы. Декодированные инструкции функций собираются обходом по ветвям
   (`decodeM68kInstruction`), из них извлекаются:
   - константы `An` (`LEA`/`MOVEA #imm`) и индексные обращения `base + index*scale` (PC-relative или
     `An`-константа) — статические якоря таблиц;
   - `immediates[] { value, size }` и `operandSize` каждой инструкции (расширение лёгкого декодера
     68000 для Этапа 10.3): нужны для правил и оценки размера элемента.
   - диапазоны реально декодированного кода (для исключения кода из данных; `fn.endAddress` карты
     кода может включать цели jump-таблиц).
2. **Трасса чтений ROM.** Для каждого fuzz-прогона (idle `controller1 = 0x7f` + PRNG-паттерны кнопок
   с фиксированным seed) запускается `runM68kEmulator` в `exceptionMode: "vector"` с
   `memoryTrace { addressRanges: [0, rom.length), includeReads: true, includeWrites: false,
   includeInstructionAddress: true, maxRecords }`. Записи агрегируются по адресу (число чтений,
   размеры, сайты инструкций, прогоны) и по сайту. Усечение трассы даёт warning и
   `fuzzTruncatedRuns`.
3. **Тексты.** ROM сканируется на максимальные ASCII-серии (0x20..0x7E) длины `minTextLength..4096`;
   отсеиваются повторы, цифро-символьные и смешанные без пробелов фрагменты (эвристика против
   случайных печатных байтов кода/графики). Строки внутри кода без ссылок/чтений отбрасываются.
   Доказательства: static-ref из кода, runtime-чтения по адресам строки, значения таблиц указателей
   (`table-pointer`). `confidence: high` — ссылочная фраза с нулевым терминатором вне кода.
4. **Таблицы.**
   - Якоря: статические ROM-ссылки и индексные базы вне реального кода/текста (якорь без индексного
     доступа и без нескольких динамических адресов таблицей не считается);
   - к динамическим чтениям от якоря добавляются адреса в пределах `maxTableSpanBytes` с разрывами
     не более 32 байт; остальные динамические чтения вне якорей группируются по разрывам ≤ 32 байт
     (минимум 2 различных адреса);
   - перекрывающиеся черновики объединяются;
   - размер элемента — доминирующий размер динамических чтений (иначе `operandSize`/масштаб
     индексного доступа); `observedStride` — НОД разностей отсортированных динамических адресов;
     `recordStride = max(observedStride, elementSize)`; `elementCount` — по максимальному
     прочитанному адресу и stride (для статической оценки — ограниченный скан
     `maxStaticTableElements` с остановкой на границах кода/данных и трёх нулях);
   - роль: `pointer-table` — 4-байтные элементы, ≥75% значений похожи на чётные адреса ROM;
     `record-table` — stride > размера элемента; `lookup-table` — 1/2-байтные элементы, ≥4
     элементов, max ≤ 0xFF; иначе `data-table`;
   - `confidence`: `high` — ≥2 динамических адреса + runtime-чтения + статический якорь; `medium` —
     ≥2 динамических адреса либо индексный доступ с runtime-чтениями; `low` — только статическая
     оценка/одиночное чтение.
5. **Правила.** Для каждой инструкции с `immediates` (MOVE/MOVEA/MOVEQ, ADDQ/SUBQ, ADDI/SUBI/CMPI/
   ANDI/ORI/EORI и т.п.) значение фильтруется (0, 1 и похожие на адреса ROM/железа пропускаются).
   Роль: `threshold` (`cmpi`/`cmp`/`cmpa`/`chk`), `mask` (`andi`/`ori`/`eori`), `modifier`
   (`add`/`sub`/`addq`/`subq`/...), иначе `constant`. Контекст памяти: той же инструкции (data ref
   или runtime-чтение) либо до 4 предыдущих инструкций функции (чтение ROM или статическая ссылка,
   включая порты ввода/VDP). Одинаковые `(size, value)` агрегируются в один кандидат с
   `occurrences[]`, `functionCount`, `readContextCount` и `evidence[]`; `high` — threshold/mask с
   memory-context или повторы в ≥2 функциях с memory-context.

## Ограничения

- Всё это эвристические **кандидаты с доказательствами**, а не доказанное семантическое знание:
  таблицы/правила требуют последующей проверки (10.4–10.6, автоконфиг).
- Динамическая часть зависит от fuzz-входов (3-кнопочный контроллер 1, фиксированные кадры/шаги):
  редкие ветви, 6-кнопочный протокол, длинные загрузки и таблицы вне исполненных путей видны только
  статически (низкая уверенность/статическая оценка).
- Таблица привязывается к базовому адресу якоря; косвенные/вычисляемые базы, таблицы с
  нестандартным индексом или чтением только дальних полей записей могут не распознаться или получить
  неточный `elementCount`/`recordStride`. Строгий 68000 не масштабирует индекс (scale в brief
  extension word игнорируется) — `observedStride` из трассы важнее статического `scale`.
- Код и данные в одном диапазоне/самомодификация и таблицы внутри кода отсекаются эвристикой
  диапазонов инструкций; jump-таблицы могут попасть в `pointer-table` как обычные таблицы указателей.
- Тексты — только ASCII; кодировки шрифтов/тайловые тексты, UTF-16 и сжатые строки не
  декодируются; качество фильтра печатных фрагментов эвристическое.
- Правила — только немедленные константы инструкций в контексте чтения памяти; переменные,
  вычисляемые из таблиц, и семантика формул не восстанавливаются.
- Лимиты (`maxTables`/`maxTexts`/`maxRules`, `maxTableSpanBytes`, `maxMemoryRecords`,
  `maxStaticTableElements`) при превышении дают `warnings` и валидный частичный отчёт; статический
  скан таблиц ограничен эвристикой остановки.
- Отчёт и артефакты — производные dev-данные только в `workspace/extracted/`; ROM не коммитится и
  путь к ROM в отчёт не попадает.
