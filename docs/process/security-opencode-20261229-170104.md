# Аудит безопасности шага ROADMAP 16.3 — графика и уровни ремейка

## Вердикт

**Блокирующих уязвимостей (P0/P1) нет.** Новый код шага не расширяет поверхность атаки
недоверенным вводом: конфиг `remake.graphics` и JSON-ассеты тайлсетов/манифест валидируются
`.strict()`-zod-схемами с ограничениями размеров и regex-идентификаторами, пути манифеста
проверяются дважды (схемой `isSafeRemakeAssetPath` + `readExtractedSource` с `isInside`/`realpath`),
запись Builder идёт через существующий `copyAsset` с symlink-проверкой, Studio-правка
`level-tile-pixel` проверяет границы тайла/палитры/байтов и валидируется `parseLevel` при сборке,
Runtime-изменения (`pixelOffsetX/Y`, `drawSceneSprites`) — чистая арифметика по уже
валидированным полям. P2-hardening остаются только уже зарегистрированные в TD-132 (symlink/`outputRoot`
и бюджет эмуляции); P2-3 (`metatiles.words` без `.max()`) исправлен и проверен, новых
эксплуатируемых векторов не найдено.

**Повторная проверка после фикса P2-3 (обновление):** в `packages/contracts/src/remake-graphics.ts:250`
добавлен `.max(4096 * 8 * 8)` на `tilesetMetatilesSchema.words`; форма и границы валидации
корректны (максимум `count*widthTiles*heightTiles` при `count ≤ 4096`, `width/height ≤ 8`),
`npx vitest run tests/remake-graphics.test.ts` — 10/10 passed; гейты сборки/типов/границ/доков/
`npm test` (1247 passed/17 skipped)/`test:e2e` (11 passed) — по таблице main. Уточнение по цифрам
принято: `0.967453` (2333 отличия) — совпадение тайлов/палитры без SAT-спрайтов, `0.9982`
(130 отличий) — с наложением спрайтов; это согласованные измерения, замечание вне зоны
безопасности снято. Новых P0/P1 нет, P2-3 закрыт.

## Область проверки

- **Шаг:** ROADMAP 16.3 (контракт `remake.graphics`, Extractor VDP-графика, Builder
  tilesets/level data adapter, Runtime `pixelOffset` + спрайты level-сцены, Studio
  `level-tile-pixel`, Dune-конфиг).
- **Диапазон ревизий:** рабочее дерево относительно HEAD `ec8251f` (20 изменённых файлов
  + неотслеживаемые `packages/contracts/src/remake-graphics.ts`,
  `services/extractor/src/core/remake-graphics.ts`, `tests/remake-graphics.test.ts`,
  `knowledge/remake-graphics.md`, `docs/process/{audit-opencode-20261229-165152,dune-step-16.3-20261229}.md`).
- **Ключевые файлы:** `packages/contracts/src/{remake-graphics,remake-pack,types,index}.ts`,
  `services/extractor/src/core/remake-graphics.ts`, `services/builder/src/{remake-export,remake-assemble}.ts`,
  `packages/runtime/src/remake/{level-renderer,main}.ts`,
  `services/studio/src/{studio-edit,studio-render,studio-client-source,studio-assistant}.ts`,
  `scripts/mcp-browser.mjs`, `src/index.ts`, `workspace/games-configs/dune.json`,
  `knowledge/{remake-graphics,browser-remake}.md`, `docs/{architecture,history,tech-debt}.md`, `ROADMAP.md`.
- **Гейты из таблицы reviewer (полные прогоны не повторялись):** `npm test` pass
  (102/1 skipped, 1247/17), target `tests/remake-graphics.test.ts` 10/10, `npm run typecheck` pass,
  `npm run build` pass, `check:boundaries` 14/14, `docs:check` pass, `git diff --check` pass,
  `test:e2e` 11 passed (по main).
- **Точечные проверки security:** чтение изменённых файлов целиком в контексте
  (`readExtractedSource`/`copyAsset`/`resolveSafeOutputPath` в `remake-export.ts`,
  level-adapter (`level:<id>`) и `makeJsonAssetAdapter`/`findAssetByPath` в `remake-assemble.ts`,
  `levelSchema`/`isSafeRemakeAssetPath` в `remake-pack.ts`, `attr`/`escapeHtml` в `studio-render.ts`,
  CLI-блок `extract-all` в `src/index.ts`); сверка диффа `dune.json` на состав (только поля
  конфига, без байтов/секретов); `git status --porcelain --ignored` — ROM/`extracted`/`oracle`/`.env`
  остаются ignored. `npm audit --omit=dev` не запускался: `package.json`/lock-файлы не менялись.
  Негативные тесты по новым векторам: существующие `tests/remake-graphics.test.ts`
  (unsafe path `../escape.json`, sha256/id/metadata mismatch, битый `tilesBase64`, границы
  `level-tile-pixel`, `colorIndex` вне палитры) покрывают основные негативы; дополнительных
  репро-тестов не требовалось.

## Находки P0/P1

Нет.

## Находки P2

### P2-1. API `extractRemakeGraphics` пишет в `outputRoot` и подкаталоги без проверки границ/symlink-целей (уже TD-132)

- **Где:** `services/extractor/src/core/remake-graphics.ts:642-702` (`fs.mkdirSync`/`fs.writeFileSync`
  по `outputRoot/levels`, `outputRoot/graphics/tilesets`, `outputRoot/graphics/sprites`).
- **Класс:** CWE-59 (follow link / symlink), CWE-22-класс в API-слое.
- **Вектор:** CLI (`src/index.ts:6215`) передаёт корень, проверенный `resolveExtractedOutputPath`,
  но дочерние каталоги/файлы (`levels/`, `graphics/tilesets/` и т.д.) создаются/пишутся без
  повторного `resolveRealPath`/`isInside` на каждую цель. Локально подменённый symlink/junction
  в `workspace/extracted/<game>/levels` или в конкретном `<id>.json` уводит запись за пределы
  `workspace/extracted`. Прямой вызов API с произвольным `outputRoot` не проверяется вовсе.
- **Почему P2:** требуется локальная подмена в gitignored `workspace/extracted/` (или
  злонамеренный вызывающий код в процессе), удалённого ввода нет; CLI-корень уже guard'ится,
  а идентификаторы `levelId`/`spriteName`/`game` не позволяют traversal (`identifierSchema`).
- **Статус/фикс:** уже зарегистрировано как **TD-132**; фикс — проверять `realpath`/`isInside`
  для каждого целевого каталога/файла до записи (паттерн `resolveSafeOutputPath` из
  `remake-export.ts`) либо явно документировать API как «вызывающий отвечает за guard».

### P2-2. DoS локального CLI через `frame`/эмулятор в `remake.graphics` (уже TD-132)

- **Где:** `services/extractor/src/core/remake-graphics.ts:168-177`, `:655-692`,
  `packages/contracts/src/remake-graphics.ts:85,173` (`frame` 1..60 000, до 32 уровней +
  64 спрайта, до 256 событий; каждый уникальный ключ `frame|region|events` — свой синхронный
  `runM68kEmulator` с `maxSteps: 1_000_000_000` без таймаута/бюджета).
- **Класс:** CWE-400 (uncontrolled resource consumption).
- **Вектор:** подменённый/ошибочный локальный `workspace/games-configs/<game>.json` с
  `remake.graphics` из десятков уникальных кадров ~60 000 блокирует `extract-all` на часы
  синхронного CPU/RAM (кэш `Map` растёт на ~128 КБ VRAM + 128 Б CRAM на ключ — незначительно,
  доминирует CPU).
- **Почему P2:** конфиг — локальный доверенный файл разработчика, сетевого/LLM-ввода нет.
- **Статус/фикс:** уже **TD-132** (паттерн TD-124/TD-126/TD-129); фикс — общий бюджет
  кадров/времени на извлечение и лимит на суммарное число прогонов эмулятора.

### P2-3. `tilesetMetatilesSchema.words` не ограничен по длине до `superRefine` — **ИСПРАВЛЕНО**

- **Где:** `packages/contracts/src/remake-graphics.ts:250` (`z.array(...).min(1)`), сверка длины
  только в `.superRefine` (`:253-262`).
- **Класс:** CWE-400 (hardening валидатора).
- **Вектор:** подменённый локальный `extracted/<game>/graphics/tilesets/<id>.json` с массивом
  `words` в миллионы чисел парсится/аллоцируется целиком до отклонения в `superRefine`
  (аналогично `levelSchema.layers[].words`, существующий паттерн). Полезная верхняя граница
  известна: `count ≤ 4096`, `widthTiles/heightTiles ≤ 8` → максимум 262 144 слова.
- **Почему P2:** ввод локальный (gitignored `workspace/extracted/`), но защита тривиальна.
- **Статус/фикс:** **закрыто** — `packages/contracts/src/remake-graphics.ts:250` получил
  `.max(4096 * 8 * 8)`; `tests/remake-graphics.test.ts` 10/10 passed. (Опционально — аналогичный
  `.max()` для `levelLayerSchema.words` в `remake-pack.ts` вне шага 16.3.)

## Проверенный чек-лист

- **Пути и ФС:** `levelId`/`spriteName`/`game`/`id` — `identifierSchema` (`^[A-Za-z0-9][A-Za-z0-9._-]*$`),
  traversal через ключи (`..`, `/`, `\`, абсолютные пути) невозможен; `planeAddress`/`satAddress`
  — hex-regex + проверка границ VRAM (`readPlaneWords`, `readSatFrameSpec`); `tilesetManifestEntry.asset`
  — `isSafeRemakeAssetPath` (без `..`, `\`, `\0`, схем, абсолютных) + повторная проверка в Builder;
  `readExtractedSource` — `isInside(gameDirAbs)` + `resolveRealPath`/`isInside(realExtractedRoot)`;
  `copyAsset` → `resolveSafeOutputPath` (lexical + realpath `isInside(extractedRoot)`); запись в
  `extractRemakeGraphics` — см. P2-1 (TD-132). Обходов path-guard не найдено.
- **Инъекции команд:** новых `exec`/`execFile`/`spawn`/shell-строк нет; `r2`/эмулятор вызываются
  API-функциями, не через CLI-строку. Injections: нет.
- **Веб/Studio:** форма `level-tile-pixel` в `studio-render.ts:323-328` интерполирует только
  числа (`tileCount/tileWidth/tileHeight`) и `attr(level.id)` (escaped); предупреждения пака
  рендерятся через `escapeHtml` (`:266`, `:659`); клиентский `buildEdit` берёт `levelId` из
  `data-level-id` (экранирован) и числовые поля; MCP-схема и схема ассистента валидируют новый
  тип; Studio-edit использует `identifierSchema`/`intSchema` с `min/max`, `levelId` ищется
  через `loadLevel` (не путь). CSP/HTTP-слой шагом не менялись; действий через GET, header
  injection, листинга директорий и утечки stack trace в изменениях нет.
- **Исполнение недоверенного кода:** новых `eval`/`new Function`/`vm`/codegen нет; новый тип
  редактирования идёт через существующий валидируемый конвейер `applyStudioEdit` → Project-слой →
  `assembleRemakePack` (`parseLevel` + `makeJsonAssetAdapter`, `cloneJson`), без подмены
  произвольных путей/функций; base-only ассеты и `virtual:*` модули не затронуты.
- **Валидация и DoS:** `remakeGraphicsConfigSchema` — `.strict()`, лимиты на 32 уровня/64 спрайта,
  64 кадра, 256 событий, `atlasWidth` ≤ 8192, `preview` ≤ 1024×1024, `hits`/`paletteLines` ≤ 4×16;
  `tilesetAssetSchema` проверяет точную длину base64 и метатайлов, `words` ограничен
  `.max(4096 * 8 * 8)` (P2-3 закрыт); `base64Schema` — regex без
  ReDoS, длина ≤ 4 М; prototype pollution — ключи record начинаются с `[A-Za-z0-9]`, `__proto__`
  отклоняется; DoS эмулятора — P2-2 (TD-132); `extractMetatilesFromPlane`
  ограничен 64×32 и 4096 уникальных блоков; циклы по `tileIndex`/кадру ограничены.
- **LLM-границы:** шаг не добавляет вызовов LLM; в ассистент добавлен только enum/пример типа
  `level-tile-pixel`, ответ по-прежнему валидируется `StudioEdit`-схемой; секретов в промпте/
  отчётах нет.
- **Сеть, Docker, зависимости:** зависимости не менялись (`package.json`/lock не в диффе), новых
  install-скриптов/пакетов нет; оракул/Docker не затронуты; сетевых вызовов в новом коде нет.
- **Утечки и юридический периметр:** в диффе/неотслеживаемых — только код/тесты/доки/конфиг
  Dune (без байтов тайлов/ROM); `tilesBase64` в тестах синтетический (`Buffer.alloc`);
  `workspace/extracted`, `workspace/roms`, `workspace/oracle`, `.env` — gitignored; ROM-хеш в
  отчёте шага — только метаданные; абсолютных пользовательских путей и секретов в диффе нет.

## Пробелы тестов безопасности

- Нет негативного теста на symlink-цель записи API `extractRemakeGraphics` (`outputRoot/levels`
  → наружу) — закрывается вместе с TD-132.
- Нет теста на верхнюю границу `metatiles.words` (отклонение слишком длинного массива) —
  `.max(4096 * 8 * 8)` добавлен (P2-3), но отдельным негативным тестом не закреплён.
- Нет теста на попытку `levelId`/`spriteName` с traversal-символами (`../x`, `a/b`) в
  `remake.graphics` (сейчас отклоняется схемой, но явного теста нет) — можно добавить в
  `tests/remake-graphics.test.ts` (связано с TD-133).
- `level-tile-pixel`: синхронность схем `studio-edit.ts` ↔ `scripts/mcp-browser.mjs` ↔
  `studio-assistant.ts` по-прежнему только ручная (TD-133).

## Примечание вне зоны безопасности — снято

Уточнение main: `0.967453` (2 333 отличия) — совпадение тайлов/палитры **без** SAT-спрайтов,
`0.9982` (130 отличий) — **с** наложением спрайтов; оба числа согласованы в отчёте шага,
`knowledge/remake-graphics.md`, `knowledge/browser-remake.md` и TD-131. Замечание о
несогласованности цифр снято; на безопасность не влияло.
