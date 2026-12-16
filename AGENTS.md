# AGENTS.md — контекст для AI-агентов

Проект: ai-gen-reverser — оркестр AI-агентов для реверс-инжиниринга ROM Sega Genesis (.gen).
Стек: Node.js + TypeScript (ESM, NodeNext), vitest, Docker, radare2. Прогресс — по ROADMAP.md.

## Команды

- npm test — vitest (синтетическая фикстура ROM; r2/dune-сьюты скипаются без r2/ROM)
- npm run typecheck — tsc -p tests/tsconfig.json (src + tests)
- npm run build — tsc → dist/
- Интеграция с r2 и реальным ROM: docker-compose run --rm --entrypoint npm ai-reverser test

## Конвенции (нарушать нельзя)

- Относительные импорты только с .js: "../types/index.js" (NodeNext)
- Внешние процессы — только execFile с argv, никогда exec со строкой
- Инструменты проекта (src/tools) работают только внутри workspace/ (path-guard) — это инвариант рантайма; тебя, coding-агента, он не ограничивает в правке src/tests
- r2 — только для файлов workspace (command-policy)
- ROM-файлы не коммитим (workspace/roms/ в .gitignore); тесты — на фикстуре tests/helpers/fixture-rom.ts
- Извлечённые данные не коммитим (workspace/extracted/ в .gitignore) — это производные лицензированного ROM
- Числа/адреса в отчётах — детерминированный рендер из RomInfo, не через LLM

## Процесс

- Этап ROADMAP закрывается только зелёными test + typecheck + build
- Перед работой сверяться с последним коммитом main
- Коммиты: "step N: описание" (инфра — "chore: описание")

## Карта кода

src/core — цикл агента / LLM-провайдер / шина / shared-context
src/tools — инструменты (rom-parser, disassembler, asset-extractor, workspace, git, command, policy, path-guard)
src/agents — агенты (rom-inspector)
tests — vitest + фикстура; knowledge — справки по Genesis; workspace — roms/extracted/games-configs
