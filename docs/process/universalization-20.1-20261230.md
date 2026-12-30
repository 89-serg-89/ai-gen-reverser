# Универсализация 20.1: Sonic, корпус ROM, паспорта качества и отчёт о покрытии/пробелах

- **Дата:** 2026-12-30
- **База:** `252605b` (закрытие техдолга после этапа 19)
- **Окружение:** Node.js v22.23.4; локальные ROM в gitignored `workspace/roms/`:
  - Dune — `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen`, 1 048 576 байт, SHA-256 `b1bbe73186e0902fa8b2db0f227bf306e3d6a80fe592f927d1aa9d60c0f335ba`;
  - Sonic — `workspace/roms/sonic/Sonic The Hedgehog (USA, Europe).gen`, 524 288 байт, SHA-256 `46160baa06362c711c9f1a5017cb7371026444936c8af5e93a78996cf32ff2a6`.
  - `r2` в PATH отсутствует, `OPENAI_API_KEY` не задан (детерминированный маршрут); dev-оракул установлен в `workspace/oracle/`.
- **Цель:** перенести конвейер ремейка на Sonic и корпус ROM, получить паспорта качества A/B/C/D и отчёт о покрытии и пробелах; исправить блокеры, найденные на реальных ROM.

## Что исправлено в коде

1. **`extract-all` больше не валится из-за опциональных секций `full-reverse`.** У Sonic/произвольного ROM без ручных `sounds.music`/`logic.functions` (SMPS-музыка не извлекается MIDI-экстрактором, `r2`/LLM недоступны) `full-reverse` возвращал `manifest.ok=false`, и `extract-all` завершался кодом 1, хотя ядро, `mutability-markup`, `lifted-program`, `generated-rules` и Remake Pack успешно создавались. Теперь неполные опциональные секции (звук/логика) — предупреждение (`Full reverse optional sections incomplete (sound: ..., logic: ...); continuing extract-all`), а ошибка обязательной графики (заглавный экран/палитра) и обязательных шагов конвейера по-прежнему даёт `failed = true` и код 1. `full-reverse` как отдельная команда сохраняет прежний код 1.
2. **Паспорт качества читает реальные `lifted-program.json`.** Лимит размера JSON-артефакта поднят с 16 до 64 МиБ (`QUALITY_PASSPORT_MAX_ARTIFACT_BYTES`): реальные артефакты Dune (39,7 МБ) и Sonic (22,6 МБ) раньше помечались `semantic.lifted-invalid` («exceeds 16777216 bytes»), из-за чего паспорт не мог подняться выше C даже при валидных lifted/rules/markup. Предпроверка сложности (узлы/массивы/глубина) и запрет symlink/выхода из `extracted/<game>/` сохранены.
3. **Дефолт кадров паспорта — 240 вместо 30.** Реальные ROM показывают первый видимый экран после ~100–140 кадров (Dune — кадр 105, Sonic — 134); с 30 кадрами паспорт по умолчанию ставил `D/no-display` всем реальным играм. `DEFAULT_QUALITY_PASSPORT_FRAMES = 240` (override `--frames` сохранён), `corpus` по-прежнему по умолчанию 30 кадров.

## Локальные прогоны

Логи и артефакты — в gitignored `workspace/extracted/` (байты ROM/ассетов в отчёт не входят).

| Команда | Результат |
| --- | --- |
| `extract-all "workspace/roms/sonic/..."` | код 0, `Extract all completed`; Sonic: 1324 функции связанного ядра, `lifted-program.json` 1324 функции (6 подсистем), `generated-rules` (1 сущность, 16 таблиц, 64 константы, 16 entry point), Remake Pack: 2 сцены (`title`, `native`), 3 ассета, 1 палитра; предупреждения — отсутствуют `sounds.music`/`logic.functions` и хуки без обработчиков |
| `process-all --mode remake --no-scan --rom "./workspace/roms/sonic/..." --force` | код 0: `total 1, done 1, failed 0`, `DONE ... -> sonic` (очередь `/workspace/extracted/queue/sonic-report.json`) |
| `build-remake sonic` | код 0; `runtime.js` 4 542 133 Б, 3 встроенных ассета; правовой контур `local-only` (в паке есть `native`/ROM-производные); предупреждения: 2 `Function dispatch ... unresolved implementation` (`waitForVBlank`, `structAccessRoutine`) и хуки без обработчиков |
| `quality-passport --oracle --tool-fingerprint 20.1-240-artifact64k` | код 0; отчёт `workspace/extracted/corpus/passport.json`, 2 ROM, `frames: 240`, `compareOracle: true`; грейды: `A 0, B 0, C 2, D 0`, средний балл 50, 5 открытых причин/5 пунктов очереди |
| `corpus-metrics --include-local --no-synthetic --no-fuzz --frames 240 --output extracted/corpus/metrics-20.1.json` | код 0; 2 ROM проанализировано, 0 ошибок; отчёт `workspace/extracted/corpus/metrics-20.1.json` |

### Паспорта качества (реальный корпус)

| ROM / игра | Грейд | Что прошло | Причины |
| --- | --- | --- | --- |
| Dune (`dune`) | **C** (50) | `starts`, `menu` (кадр 105), точное ядро (1267 функций), Remake Pack (9 сцен, 40 ассетов), lifted/rules/markup валидны (1267 функций) | `corpus.no-gameplay`; `oracle.frame-divergence`, `oracle.ram-divergence`, `oracle.audio-divergence`; `semantic.coverage-missing` |
| Sonic (`sonic`) | **C** (50) | `starts`, `menu` (кадр 134), точное ядро (1324 функции), Remake Pack (2 сцены, 3 ассета), lifted/rules/markup валидны (1324 функции) | `corpus.no-gameplay`; `oracle.frame-divergence`, `oracle.ram-divergence`, `oracle.audio-divergence`; `semantic.coverage-missing` |

Синтетические грейды A/B/C/D остаются проверенными в `tests/quality-passport.test.ts` (в т.ч. новые проверки дефолта 240 кадров и лимита 64 МиБ). Реальные игры честно получают C: до gameplay без сценария ввода не доходит, семантический пересказ не сдан, а HLE M68kState-эмулятор расходится с оракулом по кадрам/RAM/аудио (точное ядро не проверялось через `equivalence`).

### Отчёт о покрытии и пробелах (`corpus-metrics`)

Сводка по двум реальным ROM:

- **Код:** 709 функций (Dune 532, Sonic 177), 39 327 инструкций, 1 315 464 байт кода, 173 jump-таблицы, 2603 прямых вызова, 94 косвенных (76 разрешено), 6 неразрешённых целей; fuzz отключён (`--no-fuzz`), поэтому покрытие fuzz 0%.
- **Данные:** 143 таблицы, 256 текстов, 256 правил; `parsedDataBytes` 650 из 257 400 non-code байт (`dataShareRatio` 0.25%, `accountedByteRatio` 83.7%), `unclassifiedBytes` 256 750.
- **Звук:** драйвер известен у 1/2 (GEMS у Dune), 160 песен и 6 таблиц патчей (Dune), у Sonic драйвер `unknown` без песён/таблиц (SMPS без MIDI-экстрактора).
- **Графика:** 482 проанализированных кадра, 291 с включённым display, 3 сцены, 10 палитр, 172 тайла, 0 спрайт-кадров, 0 анимаций, 3 уровня.
- **AutoConfig:** 1031 evidence, секции 6 derived / 4 partial / 4 not-derived.
- **12 уникальных пробелов** (256 930 единиц): `data.unclassified-bytes` (2 ROM, 256 750), `data.low-confidence-table` (2, 143), `code.unresolved-indirect-call` (2, 18), `autoconfig.section-not-derived.compression|gameplay` (2+2), `autoconfig.section-partial.graphics|sound` (2+2), `graphics.no-sprites` (2, 2), `code.unresolved-target` (1, 6), `sound.driver-unknown`/`sound.no-song-candidates`/`sound.no-patch-table-candidates` (1 каждый).

## Обнаруженные пробелы (кандидаты в 20.2+)

1. **Рантайм/эмулятор на Sonic после Start быстро исчерпывает heap.** `corpus` с manifest-входом (Start на кадре 150, 360 кадров) падает с `JavaScript heap out of memory` (~4 ГБ) примерно через 56 с; без ввода 600 кадров также падает по heap, тогда как 240 кадров проходят. Это блокирует достижение `gameplay` в корпусе по реальным играм и длинные прогоны; заведён TD-151.
2. **Remake Pack Sonic — базовый:** только `title` (PNG из конфига) и `native`, без `remake.screens/texts/graphics/audio/gameModel` и без открытой логики; `build-remake` собирается, но это не полноценный ремейк Sonic. Закрытие — контент/конфиг Sonic и универсальный путь для платформеров (20.2).
3. **Паспортный грейд реальных игр ограничен C:** нужны сценарии ввода для `gameplay`, `semantic-coverage` (пересказ/миграция), а для A/B — валидное `equivalence` или совпадение с оракулом (текущие расхождения кадров/RAM/аудио на 240 кадрах).
4. **`corpus-metrics` без fuzz** показывает 0% покрытия кода; с fuzz на реальных ROM время/память растут, а Sonic-драйвер статически не распознан как SMPS в `sound-map` (известное ограничение).

## Процесс и безопасность

- Ревьюер: CHANGES REQUESTED → APPROVE (исправлены P1 — ошибка обязательной графики снова даёт код 1, опциональны только звук/логика; P2 — перечень `history.md` в `docs/README.md`; добавлен CLI-тест отказа графики).
- Security: P0/P1 нет (`docs/process/security-opencode-20261230-172219.md`); P2 о двойном `JSON.parse` крупного артефакта (пиковая память, локальный вектор) вынесен в TD-152; добавлен негативный тест вложенности JSON.

## Следующие шаги

- 20.2: закрыть разрывы из отчёта (эмулятор/память длинных прогонов, Sonic-контент ремейка, сценарии ввода/паспорт, сверка с Definition of Done North Star).
- 20.3: реальные данные кампании Dune (TD-148) — отдельным шагом.
