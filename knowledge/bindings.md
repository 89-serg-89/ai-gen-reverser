# Слой `bindings`: подмена отображения и звука (Этап 13.2)

Слой `bindings` проекта позволяет менять **представление** (спрайты, сцены, палитры)
и **звук** (музыка/SFX) игры, не изменяя её логику и состояние. Логика продолжает
работать с оригинальными ID/адресами; подмена происходит только в момент выбора
спрайта/сцены/палитры для рендера или ID трека/SFX для воспроизведения.

## Контракт

- `packages/contracts/src/project.ts`: слой `kind: "bindings"`, изменения `set`/`remove`
  (`targetId` — ID привязки в Base Pack, `binding { kind, targetId, sourceId, address?, description? }`).
  Виды: `entity`, `sprite`, `sound`, `scene`, `palette`, `logic`, `memory`, `hud`, `other`.
- `packages/contracts/src/base-pack.ts`: `markup.bindings[]` — разметка (включая
  memory-привязки 13.1). Для подмены палитры VDP точной копии разрешена цель `palette:vdp`.
- `packages/contracts/src/remake-pack.ts`: `RemakePack.bindings?` — действующие
  runtime-привязки (только виды `entity`/`sprite`/`scene`/`palette`/`sound`):

```jsonc
{
  "bindings": [
    { "id": "binding:player-sprite", "kind": "entity",
      "targetId": "entity:missile", "sourceId": "sprite:explosion" },
    { "id": "binding:sprite-swap", "kind": "sprite",
      "targetId": "sprite:missile", "sourceId": "sprite:explosion" },
    { "id": "binding:title-scene", "kind": "scene",
      "targetId": "scene:title", "sourceId": "scene:menu" },
    { "id": "binding:arena-palette", "kind": "palette",
      "targetId": "palette:level_arena", "sourceId": "palette:alt_arena" },
    { "id": "binding:vdp-palette", "kind": "palette",
      "targetId": "palette:vdp", "sourceId": "palette:title" },
    { "id": "binding:music", "kind": "sound",
      "targetId": "track:mainTheme", "sourceId": "track:altTheme" },
    { "id": "binding:sfx", "kind": "sound",
      "targetId": "sfx:titleCue", "sourceId": "sfx:missionSelect" }
  ]
}
```

Валидация `parseRemakePack`/`validateRemakePack` проверяет уникальность ID и
ссылки на ресурсы пака: спрайты (`sprites[]`), сцены (`scenes[]`), палитры
(`palettes[]`), треки/SFX (`audio.tracks[]`/`audio.sfx[]`). `bindings` необязательно:
пак без него сериализуется как раньше.

## Семантика видов

| Вид | `targetId` → `sourceId` | Что меняется | Логика |
| --- | --- | --- | --- |
| `entity` | `entity:<type или instance id>` → `sprite:<id>` | спрайт сущности при рендере (`id` приоритетнее `type`) | не меняется |
| `sprite` | `sprite:<from>` → `sprite:<to>` | глобальная подмена спрайта в сценах и сущностях (цепочки поддерживаются) | не меняется |
| `scene` | `scene:<from>` → `scene:<to>` | отображаемая сцена title/menu/фон (фаза и переходы — прежние) | не меняется |
| `palette` | `palette:<id>` → `palette:<id>` | палитровые линии тайлового уровня (`scene.paletteId`, `level_<id>` и др.) | не меняется |
| `palette` | `palette:vdp` → `palette:<id>` | палитра VDP-кадра точной копии (рендер-оверлей CRAM) | CRAM/память/PC не меняются |
| `sound` | `track:<from>` → `track:<to>` | заменяет трек при `music`-событии | события/состояние прежние |
| `sound` | `sfx:<from>` → `sfx:<to>` | заменяет SFX при `sfx`-событии и клавишах `1..N` | события/состояние прежние |

Порядок привязок — порядок `bindings[]`; при совпадении ключа побеждает последняя.
Циклы (`sprite:a→b→a`, `scene`, `palette`, `track`) обходятся с предупреждением и
возвратом исходного ID. `logic`/`memory`/`hud`/`other`, а также привязки без `sourceId`
остаются метаданными разметки и в `pack.bindings` не попадают.

## Сборка Base + Project

`assembleRemakePack` (`services/builder/src/remake-assemble.ts`):

1. Применяет слои `bindings` к `markup.bindings` (как и раньше; `report.markup.bindings`).
2. Проецирует действующие привязки в `pack.bindings` с проверкой ссылок:
   неизвестный спрайт/сцена/палитра/трек/SFX или неверный префикс — `RemakeAssemblyError`.
3. Неизменённая база остаётся нетронутой: `base.remake.bindings` и `base.markup.bindings`
   не меняются; при пустом результате `pack.bindings` отсутствует.
4. `buildBasePackFromRemakePack(remake)` переносит `remake.bindings` в `markup.bindings`
   (если не задан явный `options.markup`), чтобы последующие проекты могли их
   переопределять/удалять по стабильному ID.

## Runtime

`packages/runtime/src/remake/presentation-bindings.ts` — `PresentationBindings` /
`createPresentationBindings(bindings, { warnings })` и
`resolveLevelPaletteOverride(presentation, pack, { sceneId, scenePaletteId, levelId })`.

- `main.ts`: создаёт резолвер из `pack.bindings`, применяет:
  - `entity`/`sprite` — `resolveEntitySprite` в `drawRuntimeEntities`, `resolveSpriteId`
    к спрайтам сцен (runtime-ы строятся по представленным сценам, исходные объекты пака
    не мутируются);
  - `scene` — `resolveDisplayScene`: сцены title/menu/background показываются через
    целевую сцену, а `GameRuntime`/переходы продолжают использовать исходные ID;
  - `palette` — `renderLevelFrame({ paletteLines })` для тайлового уровня
    (`resolveLevelPaletteOverride`); цветам заменяются линии палитры, циклы/тайлы/слои
    и коллизии остаются от уровня;
  - `sound` — `playMusic`/`playSfx` получают `resolveTrackId`/`resolveSfxId`, тогда как
    `GameRuntime` по-прежнему отдаёт исходные `music`/`sfx` события;
  - `palette:vdp` — `NativeCoreSession`/`runNativeHeadless` получают
    `paletteOverride: string[][]`; `renderVdpFrame` применяет 9-битные цвета к копии
    CRAM при растеризации (VDP-состояние/память/такты не меняются). В `?headless=1`
    палитра также участвует в хеше кадров.
- `Studio` (этап 16.4): правки `binding-set`/`binding-remove` создают слой Project
  `layer:studio-bindings` (`kind: "bindings"`, `targetId` — id привязки); живой
  предпросмотр `applyStudioProjectPreview` применяет слой `bindings` к `pack.bindings`
  и валидирует ссылки через `parseRemakePack`; UI `#editor-sound` показывает
  `tree.data.sound.bindings[]` и формы правок.
- Отладочный API: `__remakeDebug.getBindingsState()` → `{ summary, warnings }`.
- `PresentationBindings` не зависит от DOM/Node; тесты — `tests/bindings-layer.test.ts`
  (контракт, резолвер, сборка, headless-сравнение снимков/событий/скриншотов/музыки,
  точная копия с `paletteOverride`), `tests/remake-audio.test.ts` (звук из sound-map и
  правка `binding-set`/`binding-remove`).

## Ограничения

- Подмена — **презентационная**, не меняет `GameRuntime`/точное ядро/сохранения/трассы
  событий; одинаковые входы дают одинаковые снимки состояния и логические события.
- `entity`/`sprite` работают в режиме `remake` (в точной копии нет сущностей игры);
  в `fidelity` поддерживается подмена палитры VDP (`palette:vdp`), а звук точной копии
  идёт напрямую через HLE-железо и sound-привязками не заменяется.
- `scene` меняет только отображаемую сцену title/menu/фона; уровень/коллизии и
  логика `GameRuntime` остаются исходными.
- Палитра уровня заменяет линии по индексу (лишние линии исходника сохраняются);
  PNG-сцены/атласы запечены в цвете и `palette` их не перекрашивает.
- `sound`-привязки маппят точные ID трека/SFX; для нового трека в `audio.tracks[]`
  и в `SoundBank.songs[]` должен существовать соответствующий звук (иначе движок
  просто не запустит замену).
- Привязки не дают доступа к памяти/коду игры: это отдельный слой представления,
  замены функций/логики — этап 13.3 (`overrides`) и хуки SDK.
