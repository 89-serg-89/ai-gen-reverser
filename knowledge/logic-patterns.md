# Шаблоны игровой логики Genesis (Этап 5.2)

Документ — шпаргалка для `LogicAnalyzerAgent` и `TeamLeadAgent`: типовые сигнатуры
M68k-функций Sega Genesis, правила осмысленного именования и формат конфигурации
`logic.functions`. Детерминированный перевод инструкций в TS описан в
[`m68k-to-ts.md`](./m68k-to-ts.md).

## Как работает пайплайн

1. `TeamLeadAgent` вызывает `LogicAnalyzerAgent.plan()` один раз:
   - если в `workspace/games-configs/<game>.json` есть `logic.functions` — берёт
     план оттуда (`source: "config"`);
   - иначе при наличии LLM — просит LLM найти и назвать ключевые функции
     (`source: "llm"`), подсказывая кандидатов из детерминированного скана ROM;
   - без LLM — сканирует ROM на ссылки к портам контроллеров/VDP и проверяет
     кандидатов дизассемблированием (`source: "signatures"`).
2. `TeamLeadAgent` логирует план и передаёт его одним вызовом
   `LogicAnalyzerAgent.analyze()` (весь план или одну функцию, если передан
   `function-name`).
3. `LogicAnalyzerAgent` дизассемблирует каждую функцию через r2 (`DisassemblerTool`),
   переводит её детерминированным конвертером (`LogicConverterTool` / `services/extractor/src/core/m68k.ts`),
   передавая `callTargets` (адреса/имена всех функций плана) для именованных
   комментариев прямых вызовов, строит межфункциональный `callGraph`
   (`services/extractor/src/core/call-graph.ts`), добавляет в шапку TS `Description` и
   `Note: Detected signature ...`, пишет
   `extracted/<game>/logic/<snake_name>.ts` и регистрирует ассет `type: "logic"`.
4. Все функции сначала конвертируются в память и только потом атомарно записываются
   на диск (временный файл + rename, снимок прежнего содержимого для отката); при
   ошибке на N-й функции новых частичных `.ts` и ассетов не остаётся, а
   существовавшие до запуска файлы восстанавливаются.

CLI:

```bash
node dist/index.js analyze-logic <rom-path>                # все ключевые функции
node dist/index.js analyze-logic <rom-path> readJoystickInput  # одна функция по имени
```

## Конфигурация `logic.functions`

Ключ — имя TS-функции (валидный идентификатор, `camelCase`, не `sub_<addr>`):

```json
{
  "logic": {
    "functions": {
      "readJoystickInput": {
        "address": "0x004000",
        "instructionCount": 40,
        "description": "Читает состояние контроллера 1 и собирает биты кнопок."
      }
    }
  }
}
```

- `address` — hex-строка (`0x...`) или число.
- `instructionCount` — `1..1000`, по умолчанию `100`.
- `description` — необязательный комментарий (попадает в шапку TS).
- Ключи `sub_<hex>` запрещены схемой: назначение функции должно быть осмысленным.

## Сигнатуры, которые ищет `services/extractor/src/core/logic.ts`

| Сигнатура | Признаки в дизассемблере | Авто-имя (если LLM не задал) |
| --- | --- | --- |
| `controller-read` | ссылки на `0xA10000–0xA1001F` (данные `0xA10003/05/07`, управление `0xA10002/04/06/09`), маски/сдвиги | `readJoystickInput` |
| `vblank-wait` | опрос статуса VDP `0xC00004` (`btst`/`tst`/`cmp`) + обратная ветвь (цикл) | `waitForVBlank` |
| `main-loop` | обратная ветвь + вызовы `JSR`/`BSR` (обычно вместе с VBlank) | `mainLoop` |
| `jump-table` | `jmp (a0)` / `jmp d16(a0, d0.w*4)` | `dispatchJumpTable` |
| `math` | `mulu/muls/divu/divs` | `calculateCombat` (вместе с `struct-access`) |
| `struct-access` | несколько обращений вида `0x10(a0)`, `(a0, d0.w*4)` с ненулевыми смещениями | `updateUnitPosition` (с add/sub) |

`scanRomForSignatureCandidates(rom)` ищет в сыром ROM 32-битные big-endian константы
портов (`0x00A10003`, …) и эвристически определяет старт функции перед ссылкой
(ближайший `LINK A6` `4E56` или `RTS`/`RTE` `4E75`/`4E73` с пропуском padding/nop).
Это подсказка для LLM и fallback без LLM; кандидат всегда проверяется реальным
дизассемблированием и анализом сигнатур.

## Шаблон: чтение джойстика

Контроллер 1 (data) — `0xA10003`, управления направлением — `0xA10002`;
контроллер 2 — `0xA10004`/`0xA10005`; expansion — `0xA10006`/`0xA10007`.

```asm
; move.b $A10003, d0      ; прочитать порт данных
; andi.b #$3F, d0         ; отфильтровать служебные биты
; btst   #0, d0           ; проверить кнопку (пример)
; ...
; rts
```

В TS: `read8(0xA10003)`, `_setLogicFlags(...)`, `btst` → `flags.z`. Учитывайте, что
реальное чтение крестовины/кнопок на Genesis часто требует нескольких записей
в `0xA10002`/`0xA10003` (переключение направления порта) — смотрите соседние
`move.b`/`move.w` по этим адресам в функции и вокруг неё. Имя: `readJoystickInput`
(или `readController1`/`readController2`, если функция привязана к конкретному порту).

## Шаблон: главный цикл и ожидание VBlank

Статус VDP на `0xC00004`: бит 3 (`0x0008`) — вертикальный blanking; поллинг
в цикле с обратной ветвью:

```asm
; wait_vblank:
;   btst #3, $C00004
;   beq.s wait_vblank
;   jsr   updateUnits
;   jsr   calculateCombat
;   bra.s wait_vblank
```

В TS это state machine `switch (pc)`: `case` с `btst`/`tst` по `0xC00004`, затем
`if (...) pc = <адрес назад>`. Признаки: `flags.z` после опроса статуса и
условная/безусловная обратная ветвь. Имена: `waitForVBlank` (только ожидание) и
`mainLoop` (ожидание + вызовы `JSR`/`BSR` + переход назад).

## Шаблон: структура юнитов/объектов

Структуры лежат в Work RAM (`0xE00000–0xFFFFFF`, зеркало `0xFF0000–0xFFFFFF`)
или в статической таблице в ROM. Типичные признаки:

- `LEA table(pc), a0` / `MOVEA.L #$..., a0` — база таблицы/массива;
- `MOVE.W (a0), d0` / `MOVE.W d0, 0x10(a0)` / `MOVE.W (a0, d1.w*2), d2` — поля
  структуры; смещения вроде `0x0` (type/flags), `0x2`/`0x4` (x/y),
  `0x10`/`0x14` (hp/attack/owner) условны и восстанавливаются по использованиям;
- `LINK A6,#-N` / `UNLK A6` — локальный стековый фрейм функции;
- `MOVE.W (a0)+, d0` / `MOVEM.L` — проход по массиву юнитов.

Имя для обновления позиции: `updateUnitPosition` (add/sub к x/y, clamp,
запись обратно в структуру); для обхода массива — `updateUnits`. В `description`
перечисляйте восстановленные поля и смещения (например, «x = 0x10(a0), y = 0x12(a0)»).

## Шаблон: бой / расчёт урона

Признаки: `mulu`/`muls`/`divu`/`divs` (масштабирование, процент, случайный урон),
`sub.w`/`sub.l` (attack − defense), `cmp`/`bhi`/`bcc` (clamp к минимуму/максимуму),
запись результата в hp-поле структуры (`0x10(a0)` и т.п.). Имена:
`calculateCombat`, `calculateDamage`, `applyDamage`. В `description` фиксируйте
формулу/порядок полей, если он виден из дизассемблера; не выдумывайте точные
формулы, если в коде только чтение таблиц.

## Шаблон: jump-таблица / диспетчер состояний

```asm
; move.w  (a0, d0.w*2), d1
; lea     table(pc), a1
; jmp     (a1, d1.w)          ; или jmp (a1)
```

В TS 5.1 это `read16(...)` + `pc = _target` (без свёртки в `switch`). `LogicAnalyzerAgent`
помечает такую функцию сигнатурой `jump-table`, имя по умолчанию — `dispatchJumpTable`.
Если LLM видит конкретные состояния/таблицу — может назвать `dispatchState`/`handleUnitAction`.

## Правила LLM-ответа `LogicAnalyzerAgent`

LLM возвращает только JSON:

```json
{
  "functions": {
    "readJoystickInput": {
      "address": "0x004000",
      "instructionCount": 40,
      "description": "Читает состояние контроллера 1 через порт 0xA10003."
    }
  }
}
```

- Ключи — осмысленные `camelCase`-идентификаторы; `sub_<addr>` и невалидные имена
  отклоняются схемой zod, ответ повторяется с feedback (до 2 попыток).
- Каждая функция проверяется реальным дизассемблированием и конвертацией
  (`translate_m68k_function` без `outputPath`) до записи файлов.
- `description` пишется на русском и объясняет механику/поля; комментарии сигнатур
  и исходные строки ассемблера добавляются генератором детерминированно.

## Граф вызовов и именованные `JSR`/`BSR`-цели (Этап 6.6)

- `LogicAnalyzerAgent.analyze` возвращает `callGraph` (и его пробрасывает
  `TeamLeadAgent`; `FullReverseAgent` кладёт в `manifest.logic.callGraph`),
  построенный по прямым вызовам `JSR`/`BSR` и хвостовым переходам `JMP` между
  функциями плана:
  - `nodes`: `{ key, name, address, endAddress, calls, callers }`;
  - `edges`: `{ from, fromAddress, instructionAddress, to, toAddress, mnemonic, kind }`,
    где `kind` — `"call"` (`jsr`/`bsr`) или `"tail"` (`jmp`), а `to: null` означает
    неразрешённую цель;
  - `unresolvedTargets` — уникальные hex-адреса целей вне известных функций;
  - `cycles` — циклы вызовов/самовызовы (сильно связные компоненты, алгоритм Тарьяна).
- В `extracted/<game>/logic/<snake_name>.ts` прямой вызов известной функции
  помечается комментарием `// jsr -> readJoystickInput (0x000400)` (также `bsr`/`jmp`)
  перед сохранением обычной семантики `sp -= 4; write32(sp, next); pc = _target`.
- В `report.md` полного реверса появляется секция `### Call graph` (таблица
  `Caller | At | Target | Target address | Kind`, списки `Unresolved call targets`
  и `Recursion/cycles`, либо `_No direct calls detected._`); CLI `analyze-logic`
  печатает `Call graph: N edge(s), ...`, строки `Call <from> -> <to> (<addr>) at <addr> [kind]`
  и неразрешённые цели.

## Ограничения

- Детерминированный скан ROM — эвристика: он находит только ссылки на известные
  порты (`0xA10003`, `0xC00004`, …) и может ошибаться на данных/таблицах;
  границы функции определяются по ближайшему `LINK`/`RTS`/`RTE`.
- Граф вызовов разрешает только прямые статические цели в пределах известных
  проанализированных функций: косвенные вызовы (`jsr (a0)`, `jmp d16(a0, ...)`,
  jump-таблицы) и цели вне плана не разрешаются (последние попадают в
  `unresolvedTargets`). Каждая функция по-прежнему переводится отдельным окном
  инструкций (`1..1000`) и остаётся самодостаточным TS-модулем: именованный вызов —
  это комментарий к сохранённой state-machine семантике, а не межфайловый вызов TS.
- Осмысленное имя и `description` для нетривиальных механик (юниты, бой) даёт LLM;
  без LLM доступны конфиг `logic.functions` и авто-имена по сигнатурам.
- Этап 5.3 (`full-reverse`, `FullReverseAgent`) сводит уже реализованные извлекатели
  (заглавный экран, Z80-драйвер + GEMS-подобные треки, ключевые функции логики) в
  единые `extracted/<game>/manifest.json` и `report.md`; ошибки секций отражаются в
  отчёте, не прерывая остальные. Межфункциональный граф вызовов/именованные
  `JSR`-цели (6.6), `EmulatorStateTool` (6.3), RAG (6.2) и новые форматы (6.5)
  реализованы в Этапе 6.
