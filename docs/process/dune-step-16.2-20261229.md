# Шаг 16.2: тексты и шрифт игры

- **Дата:** 2026-12-29
- **ROM:** `workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen` (1 048 576 байт, SHA-256 `b1bbe73186e0902fa8b2db0f227bf306e3d6a80fe592f927d1aa9d60c0f335ba`); байты ROM/ассетов в отчёт и git не входят
- **Окружение:** Node.js 22.23.4, локальные gitignored артефакты `workspace/extracted/`

## 1. Реализация

- **Контракты:** `packages/contracts/src/texts.ts` — конфиг `remake.texts` (`textExtractConfigSchema`), манифест `texts` v1 (`extracted/<game>/texts/texts.json`), JSON-шрифт (`texts/font.json`: 4bpp-тайлы + 16-цветная палитра); `remake-pack.ts` — `fonts[]`/`texts[]`/`scenes[].texts[]`, `asset kind: "font"`, перекрёстная валидация, лимиты `fonts[] ≤ 16`, `texts[] ≤ 2048`, оверлеев на сцену ≤ 32; `base-pack.ts` — `knownIds` включает `text:`/`font:`.
- **Extractor:** `services/extractor/src/core/texts.ts` — `extractTexts` (ROM-тайлы 1/4 bpp или VRAM-кадр эмулятора `source: "vdp"` + палитра CRAM, `region` из конфига; скан null-terminated ASCII с эвристиками/принудительными адресами; `font.json` + `texts.json`); `extract-all` запускает при `remake.texts`.
- **Builder:** `remake-export.ts` копирует `texts/font.json` → `assets/texts/font.json`, сверяет `id`/метаданные с манифестом, переносит `fonts[]`/`texts[]`, откладывает применение `overlays[]` до создания всех сцен (включая levels); `remake-assemble.ts`/Studio preview применяют `data`-правки `text:<id>`/`font:<id>`.
- **Runtime:** `packages/runtime/src/remake/font-renderer.ts` — рендер глифов 4bpp `fillRect` с палитрой, `uppercase`, `wrapWidth`, `clear` (кэш декодированных байт шрифта по `WeakMap`), `drawSceneTexts`, `rasterizeRemakeText`; `main.ts` грузит `fonts[]` и рисует `scenes[].texts` на экранах и level-сцене.
- **Studio:** `StudioEdit` `text-value` (`layer:studio-text`, `kind: "data"`, target `text:<id>`, path `text`), панель `#editor-texts`, `tree.data.fonts/texts`, маршрут `GET /studio/<game>/preview/text/<id>.png` (PNG-превью строки шрифтом игры, `uppercase`/`clear` оверлея, обрезка >256 символов, `wrapWidth: 512`), `project-rebase.ts` валидирует `text:`/`font:`, MCP-схема синхронизирована.
- **Dune-конфиг (`workspace/games-configs/dune.json`):** `remake.texts.font` — `source: "vdp"`, `frame: 2200`, `tileBase: "0x0480"`, `firstChar: 32`, `glyphCount: 95`, `8×8`, `paletteLine: 2`; overlays на `menu` для `START GAME` (`0x0173FC`), `OPTIONS` (`0x017407`), `TUTORIAL` (`0x01740F`) с чёрной подложкой `clear`.

## 2. Локальная проверка Dune

- `extractTexts` по Dune-конфигу: шрифт 95×8×8 из VRAM кадра 2200, палитра CRAM линии 2 (`#000000,#AA8800,#EECC66,...`), 427 строк, 3 overlay; `parseRemakeFontAssetJson`/`parseTextsManifestJson` проходят.
- `exportRemakePack({ game: "dune" })`: `pack.fonts` 1, `pack.texts` 427, `menu.texts` 3, base-ассет `kind: "font"` 1 (30 прочих существующих warning'ов сборки).
- `build-remake dune`: `withinBudget: true`, `violations: []`, `runtimeBytes` 8 866 080 (лимит 12 МиБ), `embeddedDataUrlBytes` 8 481 153 (лимит 10 МиБ), `baseCoreDataUrlBytes` 7 310 644 (лимит 8 МиБ).

## 3. Гейты (main перед ревью)

- `npm test`: 101 файл passed / 1 skipped; 1237 тестов passed / 17 skipped.
- `npm run typecheck`: pass; `npm run build`: pass; `npm run check:boundaries`: 14/14; `npm run docs:check`: `docs/cli.md is up to date`.
- `npm run test:e2e` (Playwright Chromium): 2 файла / 11 тестов passed (включая правку текста в Studio → publish → белый пиксель текста на Canvas `/remake/dune/`).
- После P2-правок ревью/аудита/безопасности повторно: `npm run build`, `npm run typecheck`, `npx vitest run tests/texts.test.ts tests/studio-ui.test.ts tests/boundaries.test.ts` — 32 passed; полный `npm test` и `npm run test:e2e` перепрогнаны перед закрытием шага.

## 4. P2-триаж ревьюера (`APPROVE`)

- Исправлено сразу: оверлеи текста применяются после создания всех сцен (включая levels, `native` — warning); Builder сверяет `id` и метаданные `font.json` с манифестом; лимит `tilesBase64` согласован с размерами шрифта; Studio preview выбирает шрифт по overlay `fontId` и ограничивает размер/обрезку; `knownIds` включает `text:`/`font:`; поправлены формулировки `knowledge/texts.md` и список модулей `docs/architecture.md`; добавлены тесты `uppercase`/`wrapWidth`/`maxStrings`.
- Вынесено в реестр: TD-126 (API `extractTexts` не проверяет `outputDir`/symlink цели), TD-127 (пробелы тестов), TD-128 (производительность/DoS `fillRect`-рендера), TD-129 (бюджет `source: "vdp"` frame/эмуляция).

## 5. P2-триаж аудитора (`docs/process/audit-opencode-20261229-155233.md`, `APPROVE`)

- Исправлено сразу: `font.region` (`ntsc|pal`) прокинут в `extractTexts`; добавлен лимит 32 overlays на сцену в `textsManifestSchema`; Studio preview учитывает `uppercase`/`clear` оверлея.
- Вынесено в реестр: TD-127 (пробелы тестов), TD-128 (кэш/бюджет рендера); остальное закрыто правками.

## 6. P2-триаж безопасности (`docs/process/security-opencode-20261229-155620.md`)

- P0/P1 нет. Исправлено сразу: лимиты `fonts[] ≤ 16`, `texts[] ≤ 2048` в `remakePackSchema` (TD-соответствующий P2-2 закрыт правкой).
- Вынесено в реестр: TD-126 (выход за `workspace/extracted`/symlink цели `extractTexts` API, совпадает с ревьюером), TD-128 (кэш/бюджет `fillRect`-рендера), TD-129 (`source: "vdp"` frame 60 000 / синхронный эмулятор без таймаута), TD-127 (пробелы тестов безопасности).
