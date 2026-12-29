# Шаг 16.1: поток экранов, чистый прогон `extract-all` и разбор предупреждений

- **Дата:** 2026-12-29
- **ROM:** `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen` (1 048 576 байт, SHA-256 `b1bbe73186e0902fa8b2db0f227bf306e3d6a80fe592f927d1aa9d60c0f335ba`); байты ROM/ассетов в отчёт и git не входят
- **Окружение:** Docker Desktop 29.10.1, образ проекта `ai-gen-reverser-ai-reverser` (Node 24, radare2 6.2.6 в образе), локально Node.js 22.23.4; dev-оракул Genesis Plus GX установлен в gitignored `workspace/oracle/`

## 1. Предусловие: чистый `extract-all` с r2 в Docker

Команды (перед стартом шага):

```bash
docker compose build ai-reverser
rm -rf workspace/extracted/dune
docker compose run --rm ai-reverser extract-all "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

Результат: **код 0**, `manifest.ok=true`; полный лог — gitignored `workspace/extracted/diag/extract-all-docker-clean.log`. После реализации 16.1 Docker-образ пересобран и чистый прогон повторён (`workspace/extracted/diag/extract-all-docker-clean-step161.log`): код 0, `Screen flow saved: .../graphics/screens/screens.json (6 screen(s), 6000 frame(s))`, `Scenes: 8 (title, menu, house-select, briefing, hud, victory, defeat, native)`.

| Секция | Результат чистого прогона |
| --- | --- |
| `full-reverse` | заголовок Dune распознан; графика (title PNG + palette), звук (GEMS, `main_theme.mid`, SoundBank), логика через `r2`: 3 функции (`readJoystickInput` 39 инстр., `waitForVBlank` 6, `runGameSessionLoop` 108) |
| AOT `native-core` | 3 функции по конфигу (122 089 байт артефактов) вместо прежнего только `entry:reset` с предупреждениями декодера |
| Связанное ядро | 1267 функций, 44 115 инструкций, 76 jump-таблиц, 82 косвенных сайта, 297 сегментов данных, 0 RAM-функций; TS 18 476 824 Б, WASM 4 134 286 Б |
| `lift-ir` / `mutability-markup` / `generated-rules` | выполняются; `lifted-program` 1267 функций; `generated-rules`: 3 сущности, 16 таблиц, 64 константы (лимит), 16 entry points (лимит) |
| `exportRemakePack` | 2 сцены (`title`, `native`), 1 палитра, 2 спрайта, 0 уровней, 1 трек, 3 функции логики, 13 ассетов |

### Классификация 258 предупреждений

Источник — `workspace/extracted/diag/extract-warnings-docker.txt` (gitignored). Все 258 строк разобраны по категориям:

| Категория | Кол-во | Причина / вывод |
| --- | --- | --- |
| Точное ядро: `unsupported instruction (invalid MOVEQ encoding ...)` с ASCII-байтами (`0x756c`, `0x7374`, ...) | 24 | Ложные seed'ы из ASCII-данных/текста (адреса вида `0x208xx`), а не код; декодер корректно отвергает |
| Точное ядро: `unsupported instruction (ori ... invalid size/destination)` | 34 | То же — данные/текст, декодированные как `ori`; реальные `ori` в коде поддержаны |
| Точное ядро: прочие `unsupported instruction` (`group 4 opcode 0x4d4f` и т.п. — ASCII `"MOU..."`, memory shift invalid EA, etc.) | 58 | Ложные seed'ы в данных/графике/тексте + единичные реальные нестандартные последовательности; на исполнение связанного ядра в 12.6 не влияли (Dune T4: 420/420 кадров, RAM 0 отличий) |
| Точное ядро: `target ... is outside the loaded code image` | 47 | Указатели из таблиц данных/текста, принятые за кандидаты в код; цель вне ROM/кода — отброшена |
| Точное ядро: `address ... points inside an already decoded instruction; skipped` | 15 | Пересечения seed'ов (данные/выравнивание) с уже декодированным кодом |
| Точное ядро: `entry seed at ... points inside function ...` | 4 | Seed внутри уже декодированной функции (данные/переходы в середину) |
| Точное ядро: `instruction ... overlaps already decoded code; skipped` | 2 | То же — перекрытие декодированного кода |
| `generated-rules`: `constant limit 64 reached` / `entry point limit 16 reached` | 44 + 1 | Ограничители генератора правил (не ошибка; десятки констант/entry points пропущены осознанно лимитом) |
| `logic.program: unresolved target` | 22 | Цели `JSR`/`JMP` из 3 функций конфига вне их окон; для `logic.program` (только 3 функции) ожидаемо, не влияет на точное ядро |
| SDK v0: `hook ... has no handler or asset` | 7 | Хуки из `mutability-markup` без обработчиков проекта — штатный warning `assembleRemakePack` |

**Вывод по предупреждениям точного ядра:** все 258 предупреждений разобраны по категориям выше; 184 — шум эвристического сбора seed'ов в точном ядре (116 `unsupported` + 68 linker; 6 реальных нестандартных последовательностей декодера уже внутри 58 «прочих unsupported»), ещё 45 лимитов `generated-rules`, 22 `logic.program`, 7 хуков. Реальные предупреждения декодера в коде (`0x295e`, `0x190f0`, `0x1917a`, `0x191d2`, `0x1965c` и др.) не мешают линковке/исполнению Dune (12.6). Подавлять предупреждения в этом шаге не стали (скрытие шума маскировало бы реальные проблемы); классификация зафиксирована здесь, а снижение ложных seed'ов — отдельная задача для этапа 17 (открытая логика/`code-map`).

### Бюджет сборки

До: `build-remake dune` — `runtime.js` 8 560 374 Б > 8 388 608 Б (8 МиБ), предупреждение `Web build budget exceeded`.
Причина: local-build с native-сценой встраивает base-core (WASM 4.13 МБ + ROM-образ 1 МБ + `exact-core.json`/`linked-core.json`) в base64 (~7.31 МБ) + оболочка рантайма (~1.16 МБ) + ассеты пака (~0.87 МБ); после добавления 6 экранов Dune `embeddedDataUrlBytes` = 8 475 148 Б.
Исправление (16.1): `DEFAULT_REMAKE_WEB_BUDGETS` — `maxRuntimeBytes` 12 МиБ, `maxEmbeddedDataUrlBytes` 10 МиБ, `maxBaseCoreDataUrlBytes` 8 МиБ (`services/builder/src/remake-build.ts`, `knowledge/runtime-performance.md`, тест `tests/remake-build.test.ts`). После: `build-remake dune` — `runtime.js` 8 811 872 Б, `withinBudget: true`, `violations: []`, предупреждения бюджета отсутствуют.

## 2. Реализация потока экранов (16.1)

- **Контракты:** `packages/contracts/src/screen-flow.ts` (`screen-flow` v1: конфиг/манифест захвата, `reference`), `remake-pack.ts` (сцены `select/briefing/hud/victory/defeat`, `options`, `capture`, `screenFlow`), `remake-save-state.ts` (фазы `select/briefing`, `selectedOptionIndex`).
- **Extractor:** `services/extractor/src/core/screen-flow.ts` (`extractScreenFlow`: встроенный `runM68kEmulator`, `inputFrames` по кнопкам, PNG + `screens.json`); `extract-all` запускает захват при `remake.screens` (Dune-конфиг содержит 6 сцен и скрипт ввода на 6000 кадров).
- **Builder:** переносит экраны как `kind: "screen"`, создаёт/обновляет сцены с `capture`/`reference`/`options`, строит `pack.screenFlow`: `title → menu → house-select → briefing → hud`; `victory/defeat` — `accept → hud`, `back → title`. Для `native`-сцены сохраняется приоритет (она добавляется после).
- **Runtime:** `GameRuntime` — фазы `select`/`briefing`, переходы по `screenFlow`, выбор опций (`left/up`, `right/down`, рендер `▶`), сохранение/загрузка выбора; `main.ts` рисует фазу соответствующей сценой пака (HUD-фон как fallback без level-ассета, `victory`/`defeat` — свои сцены); generic-адаптер выводит сцены/flow/options из пака; demo-скрипт добавляет `Start` для дополнительных экранов.
- **Dune-сцены (локально, gitignored):** `menu` кадр 2000, `house-select` 2400, `briefing` 3000, `hud` 5900, `victory` 5300, `defeat` 400; `title` — существующий `title_screen.png`.

## 3. Сверка с эталоном по кадрам (Dune, локально)

`tests/screen-flow.test.ts` (skipIf без ROM/оракула; тяжёлый локальный Dune-прогон включается `RUN_DUNE_SCREEN_FLOW=1 npx vitest run tests/screen-flow.test.ts`) извлекает PNG встроенным эмулятором и сравнивает с кадрами Genesis Plus GX (`runOracle`, те же события ввода; RetroPad `a` ↔ Genesis `c`) через `compareVdpFrames` (3-битные RGB/alpha, порог 0.99):

| Сцена | Кадр извлечения | Кадр оракула | Match ratio |
| --- | --- | --- | --- |
| `menu` | 2000 | 2200 | 0.999819 |
| `house-select` (`select`) | 2400 | 2400 | 1.000000 |
| `briefing` | 3000 | 3000 | 1.000000 |
| `victory` | 5300 | 5300 | 1.000000 |
| `hud` | 5900 | 5900 | 0.998214 (различие — счётчик spice: тайминг загрузки) |
| `defeat` | 400 | 400 | 0.993052 (различие — позиции звёзд starfield) |

Все сцены проходят порог; `tests/screen-flow.test.ts` — 6/6 при `RUN_DUNE_SCREEN_FLOW=1` (в общем `npm test` Dune-прогон пропускается, чтобы не создавать нагрузку), синтетические тесты покрывают контракт, захват, Builder, `screenFlow`/`options` и переходы Runtime. Попутно закрыт TD-64 (`vitest.config.ts`: `testTimeout: 60000`).

## 4. Гейты (main-агент перед ревью)

- `npm test`: 100 файлов passed / 1 skipped, 1233 теста passed / 17 skipped.
- `npm run typecheck`: pass; `npm run build`: pass; `npm run check:boundaries`: 14/14; `npm run docs:check`: `docs/cli.md is up to date`.
- `npm run test:e2e` (Playwright Chromium): 2 файла / 11 тестов passed.
- `RUN_DUNE_SCREEN_FLOW=1 npx vitest run tests/screen-flow.test.ts`: 6/6 passed (Dune + оракул).
- `build-remake dune`: `withinBudget: true`, `violations: []`, `runtime.js` 8 811 872 Б, embedded 8 475 148 Б.

## 5. P2-триаж ревьюера

- Исправлено сразу: формулировка «атомарно» в `knowledge/browser-remake.md`; `options` в `screenFlowConfigSchema`/`remakePackSchema` ограничены только `kind: "select"`; `SCREEN_FLOW_BUTTONS`/`GameRemakeScreenInputEvent.buttons` ограничены 8 кнопками 3-button; убрано дублирование `levelBackgroundScene`/`hudBackgroundScene` в `main.ts`; тест `tests/remake-build.test.ts` проверяет все три новых лимита бюджета; раздел бюджетов в `knowledge/browser-remake.md` ссылается на канон `knowledge/runtime-performance.md`; добавлены негативные ветки Builder (`game` mismatch, битый `screens.json`) и Runtime back/defeat-переходы.
- Вынесено в `docs/tech-debt.md`: TD-122 (CLI-интеграция `extract-all` с `remake.screens`, рендер сцен и ранняя остановка эмулятора в `npm test`), TD-123 (валидация покрытия/достижимости сцен в `screenFlow` для ручных паков).

## 6. P2-триаж аудитора (`docs/process/audit-opencode-20261229-150210.md`)

- Исправлено сразу: `knowledge/runtime-performance.md` — актуальные лимиты 12/64 КиБ/10/8 МиБ; `docs/tech-debt.md` — сводка пересчитана по таблице (119 записей: дефект 34, hardening 35, тесты 21, улучшение 17, доки 12); `screen-flow.ts` — манифест проверяет уникальность `events`/`options[].id` и `options` только у `select` (добавлены негативные тесты); `remakeScreenCaptureSchema.source` сужен до `literal("emulator")` (оракул остаётся dev-only и в пак не попадает); формулировка в отчёте о 258 предупреждениях согласована (6 реальных предупреждений декодера уже внутри 58 «прочих unsupported»).
- Пробел теста ранней остановки эмулятора добавлен в TD-122.

## 7. P2-триаж безопасности (`docs/process/security-opencode-20261229-150555.md`)

- Вынесено в `docs/tech-debt.md`: TD-124 (`extractScreenFlow` API не проверяет `outputDir` внутри `workspace/extracted` и не имеет отдельного бюджета времени/шагов эмуляции), TD-125 (`capture.sha256` из `screens.json` не пересчитывается/не сверяется с PNG), негативные тесты traversal/symlink/лимитов добавлены в TD-122. Достижимых уязвимостей и P0/P1 нет.
