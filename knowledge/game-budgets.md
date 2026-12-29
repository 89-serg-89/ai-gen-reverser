# Бюджеты на игру (`game-budgets`, Этап 15.3)

`packages/contracts/src/game-budgets.ts`, `services/extractor/src/core/game-budgets.ts` и CLI
`game-budgets` задают лимиты на игру по трём осям — **время** (`maxDurationMs`), **размер
выходов** (`maxOutputBytes`, обычные файлы `workspace/extracted/<game>/`) и **стоимость ИИ**
(`maxAiCostMicros`) — и сравнивают с ними фактические измерения. Все суммы ИИ хранятся в целых
микро-долларах (1 USD = 1 000 000), чтобы отчёт был детерминированным и без float-погрешностей.

## CLI

```bash
# Отчёт по играм (явные slug'и или автоопределение)
node dist/index.js game-budgets [game]... [--config <path>] [--usage <path>] \
  [--output <path>] [--strict]

# Запись использования в журнал
node dist/index.js game-budgets record <game> --duration-ms <n> \
  [--ai-cost-usd <x>] [--ai-requests <n>] [--prompt-tokens <n>] \
  [--completion-tokens <n>] [--source <source>] [--usage <path>]
```

- Отчёт: если игры не переданы, целевые игры — объединение игр из журнала использования и
  каталогов `extracted/<slug>/`, у которых есть `manifest.json`, `remake/` или `core/`
  (детерминированный порядок по кодовым точкам). Явные `<game>` — только эти slug'и.
- `--config <path>` — JSON-файл внутри `workspace/` (`game-budgets-config` v1); без опции —
  встроенный профиль `DEFAULT_GAME_BUDGET_LIMITS`: 10 минут, 512 МиБ, 5 USD. Путь относительно
  `workspace/` или cwd (если попадает в `workspace/`), файл — обычный, не symlink, ≤16 МиБ;
  явно указанный отсутствующий/битый конфиг — ошибка.
- `--usage <path>` — журнал `game-usage` v1 (по умолчанию `extracted/telemetry/usage.json`,
  только `.json` внутри `workspace/extracted/`, размер файла ≤64 МиБ — хватает на 100 000
  записей); отсутствие файла по умолчанию = пустой журнал (нулевые время/ИИ), явно указанный
  отсутствующий файл — ошибка.
- `--output <path>` — отчёт `game-budgets` v1 (по умолчанию `extracted/budgets/report.json`,
  только `.json` внутри `workspace/extracted/`, атомарная запись temp+rename; не может совпадать
  с `--usage`/`--config`). Код 0 при успешном отчёте (в том числе с превышениями), с `--strict`
  — 1, если есть превышения; ошибки опций/путей/валидации — 1.
- Запись журнала (`record`): `--duration-ms` и/или любой AI-параметр обязателен; `--ai-cost-usd`
  — неотрицательная десятичная строка не более 6 знаков после точки, переводится в микро-доллары
  без float; `--source` из `process-all|extract-all|quality-passport|studio-assistant|manual|other`
  (по умолчанию `manual`). Запись добавляется в журнал атомарно; лимит журнала — 100 000 записей.
  Сейчас журнал заполняется вручную/внешней обвязкой: автоматического сбора времени и токенов ИИ
  из пайплайна в 15.3 нет (интерфейс `addGameUsageRecord`/`game-usage` готов для интеграции).

## Конфиг `game-budgets-config` v1

```json
{
  "schemaVersion": 1,
  "format": "game-budgets-config",
  "default": { "maxDurationMs": 600000, "maxOutputBytes": 536870912, "maxAiCostMicros": 5000000 },
  "games": [
    { "game": "dune", "maxDurationMs": 900000, "maxAiCostMicros": 2000000 }
  ]
}
```

- Все объекты `.strict()`; лимиты — целые `0..1e15`; `games[].game` — slug
  `^[a-z0-9][a-z0-9-]*$`, без дублей; каждое переопределение задаёт хотя бы один лимит.
- Итоговые лимиты игры = `default`, поверх которых накладываются поля её переопределения
  (`resolveGameBudgetLimits`).

## Журнал `game-usage` v1

```json
{
  "schemaVersion": 1,
  "format": "game-usage",
  "records": [
    { "game": "dune", "source": "manual", "durationMs": 125000,
      "aiRequests": 3, "aiPromptTokens": 1200, "aiCompletionTokens": 400,
      "aiCostMicros": 420000 }
  ]
}
```

- `records[]` — события; при оценке бюджета суммируются по `game` (`aggregateGameUsage`):
  `durationMs`, `aiCostMicros`, `aiRequests`, `aiPromptTokens`, `aiCompletionTokens`.
  Записи не сортируются и не дедуплицируются (это журнал затрат).
- `createEmptyGameUsage`, `validateGameUsage`/`parseGameUsageJson`/`stringifyGameUsage`;
  `addGameUsageRecord(usage, record)` возвращает новый валидированный журнал.

## Отчёт `game-budgets` v1

```json
{
  "schemaVersion": 1,
  "format": "game-budgets",
  "source": { "engine": "ai-gen-reverser", "version": "0.1.0" },
  "entries": [
    { "game": "dune",
      "limits": { "maxDurationMs": 900000, "maxOutputBytes": 536870912, "maxAiCostMicros": 2000000 },
      "usage": { "durationMs": 125000, "outputBytes": 1048576, "aiCostMicros": 420000,
                 "aiRequests": 3, "aiPromptTokens": 1200, "aiCompletionTokens": 400 },
      "status": "within", "violations": [], "contentHash": "<sha256>" }
  ],
  "summary": { "total": 1, "within": 1, "exceeded": 0,
    "totals": { "durationMs": 125000, "outputBytes": 1048576, "aiCostMicros": 420000,
                "aiRequests": 3, "aiPromptTokens": 1200, "aiCompletionTokens": 400 },
    "violations": { "time": 0, "size": 0, "aiCost": 0 } },
  "warnings": []
}
```

- `entries[]` строго отсортированы по `game` без дублей; `usage.outputBytes` — измеренный
  размер `extracted/<game>/`; `status` = `exceeded`, если есть хотя бы одно нарушение, иначе
  `within`. `violations[]` в фиксированном порядке `time` (`ms`), `size` (`bytes`),
  `ai-cost` (`micro-usd`), только при `actual > limit`.
- `contentHash` — SHA-256 канонического JSON записи без `contentHash`
  (`computeGameBudgetEntryHash`). Валидатор (`validateGameBudgetsReport`,
  `parseGameBudgetsReportJson`, `stringifyGameBudgetsReport`) пересчитывает нарушения, статус,
  хэши, сводку и проверяет сортировку/уникальность/границы; `usdToMicros`/`formatMicrosUsd` —
  детерминированный перевод USD ↔ микро-доллары.

## Измерение размера и безопасность

- `measureGameOutputSize(workspaceRoot, game)`: slug проверяется; `workspace`, `extracted`,
  `extracted/<game>` обязаны быть настоящими каталогами (symlink/junction корня или игры —
  ошибка, realpath внутри родителя); обход рекурсивный, **symlink-записи не открываются и не
  учитываются** (счётчик `linksSkipped` → warning в отчёте), учитываются только обычные файлы;
  лимиты обхода — глубина 32, 200 000 записей; непрочитанные каталоги/записи — ошибка без
  абсолютных путей в CLI-сообщении (санитизация `sanitizeQueueMessage`).
- `runGameBudgets` — чистая сборка отчёта + измерения; `buildGameBudgetsReport` не трогает ФС
  (принимает `outputBytesByGame`), `evaluateGameBudget` оценивает одну игру.
- Границы: стоимость ИИ и время берутся из журнала (не измеряются автоматически); размер
  считается по всем файлам `extracted/<game>/`, включая временные/промежуточные; отчёт не
  является гейтом пайплайна, пока пользователь сам не вызовет `--strict`/не подключит проверку.

## Тесты

- `tests/game-budgets.test.ts`: конверсия USD/микро-доллары, валидаторы конфига/журнала/
  отчёта (дубли, strict, подделка hash/status/summary), слияние лимитов и агрегация журнала,
  нарушения по всем трём осям и детерминизм, измерение размера/symlink-skip, автоопределение
  целей, CLI `record`/отчёт/`--strict`/пользовательские пути/негативы и path-guard.
