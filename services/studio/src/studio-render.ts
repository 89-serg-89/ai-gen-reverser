// Этап 13.4: серверный рендер Studio UI (без inline-JS; клиент — внешний /studio/studio-client.js).
// Панели: дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука,
// инспектор сущностей, timeline трасс, diff кадров, предпросмотр с hot reload,
// конфликты и регрессии.

import type { StudioWorkspaceSnapshot } from "./studio-workspace.js";
import type { FrameDiffStats } from "./png.js";
import { escapeHtml } from "./pages.js";

export interface StudioFrameDiffView {
  left: string;
  right: string;
  stats: FrameDiffStats;
  diffDataUrl: string;
  leftDataUrl?: string;
  rightDataUrl?: string;
}

export interface StudioPageParams {
  snapshot: StudioWorkspaceSnapshot;
  frameDiff?: StudioFrameDiffView | null;
  selectedLeft?: string;
  selectedRight?: string;
}

/** CSP Studio UI: внешний self-скрипт, inline-стили, iframe предпросмотра с того же origin. */
export const STUDIO_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self'; media-src 'self' data:; base-uri 'none'; form-action 'self'";

export function studioUrl(game: string): string {
  return `/studio/${encodeURIComponent(game)}/`;
}

function attr(value: unknown): string {
  return escapeHtml(value);
}

function mono(value: unknown): string {
  return `<code class="mono">${escapeHtml(value)}</code>`;
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 B";
  if (value < 1024) return `${Math.trunc(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function statusBadge(status: string): string {
  const cls =
    status === "pass" || status === "ok"
      ? " ok"
      : status === "fail"
        ? " failed"
        : status === "warn"
          ? " partial"
          : "";
  return `<span class="badge${cls}">${escapeHtml(status)}</span>`;
}

function renderStudioCss(): string {
  return `
:root { color-scheme: light dark; --bg:#f5f7fb; --panel:#ffffff; --text:#1b2230; --muted:#5c677a; --border:#d9e0ea; --accent:#2563eb; --code:#f0f3f8; --danger:#b91c1c; --ok:#15803d; --warn:#a16207; }
@media (prefers-color-scheme: dark) { :root { --bg:#10141c; --panel:#171d28; --text:#e6ecf5; --muted:#9aa7ba; --border:#2a3445; --accent:#7aa2ff; --code:#0c1017; --danger:#fca5a5; --ok:#86efac; --warn:#fcd34d; } }
* { box-sizing: border-box; }
body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); line-height:1.45; }
header.top { padding:12px 20px; background:var(--panel); border-bottom:1px solid var(--border); display:flex; align-items:center; gap:14px; flex-wrap:wrap; position:sticky; top:0; z-index:5; }
header.top a { color:var(--text); text-decoration:none; }
header.top nav { display:flex; gap:10px; flex-wrap:wrap; font-size:13px; }
.studio-layout { display:grid; grid-template-columns:300px minmax(0, 1fr); gap:16px; padding:16px; max-width:1800px; margin:0 auto; }
aside.sidebar { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:14px; align-self:start; position:sticky; top:70px; max-height:calc(100vh - 90px); overflow:auto; }
aside.sidebar h3 { margin:14px 0 6px; font-size:13px; text-transform:uppercase; letter-spacing:.03em; color:var(--muted); }
aside.sidebar ul { list-style:none; margin:0; padding:0; }
aside.sidebar li { padding:2px 0; font-size:13px; word-break:break-word; }
main.panels { display:flex; flex-direction:column; gap:16px; min-width:0; }
section.panel { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:16px; }
section.panel > h2 { margin-top:0; }
h1,h2,h3,h4 { line-height:1.25; }
h3 { margin-bottom:8px; }
.muted { color:var(--muted); }
.mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size:12px; word-break:break-word; }
a { color:var(--accent); }
pre { background:var(--code); border:1px solid var(--border); border-radius:8px; padding:10px; overflow:auto; font-size:12px; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
table { width:100%; border-collapse:collapse; margin:8px 0; font-size:13px; }
th, td { border:1px solid var(--border); padding:5px 7px; text-align:left; vertical-align:top; }
th { background:color-mix(in srgb, var(--panel) 82%, var(--border)); }
.badge { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; border:1px solid var(--border); color:var(--muted); }
.badge.ok { color:var(--ok); border-color:var(--ok); }
.badge.failed { color:var(--danger); border-color:var(--danger); }
.badge.partial { color:var(--warn); border-color:var(--warn); }
.grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:12px; }
.card { border:1px solid var(--border); border-radius:8px; padding:12px; background:color-mix(in srgb, var(--panel) 94%, var(--bg)); }
.card h3 { margin-top:0; }
.button { display:inline-block; padding:4px 8px; border:1px solid var(--border); border-radius:6px; background:var(--panel); color:var(--text); text-decoration:none; cursor:pointer; font-size:12px; }
.button.small { padding:2px 6px; }
input, select, textarea { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:5px; padding:2px 5px; font-size:12px; }
input[type="color"] { width:34px; height:28px; padding:0; }
.inline-form { display:inline-flex; align-items:center; gap:4px; margin:2px; }
.field { display:inline-flex; align-items:center; gap:4px; margin:2px 6px 2px 0; font-size:12px; }
.field input[type="number"] { width:64px; }
.field input.wide { width:160px; }
.swatch-row { display:flex; flex-wrap:wrap; gap:4px; margin-bottom:6px; }
.swatch-wrap { display:inline-flex; align-items:center; gap:2px; border:1px solid var(--border); border-radius:6px; padding:2px; }
img.preview { max-width:100%; height:auto; image-rendering:pixelated; background:#000; border:1px solid var(--border); border-radius:6px; }
img.preview.small { max-height:80px; }
.timeline-bar { display:flex; height:22px; border:1px solid var(--border); border-radius:5px; overflow:hidden; margin:6px 0; }
.timeline-bar span { display:block; height:100%; min-width:3px; border-right:1px solid var(--panel); }
.seg-a { background:#2563eb; } .seg-b { background:#16a34a; } .seg-c { background:#d97706; } .seg-d { background:#9333ea; }
.status-line { font-size:13px; padding:6px 10px; border:1px dashed var(--border); border-radius:6px; margin-bottom:8px; }
.status-line[data-error="true"] { color:var(--danger); border-color:var(--danger); }
.two-col { display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:12px; }
.pill-list { list-style:none; padding:0; margin:0; display:flex; flex-wrap:wrap; gap:4px; }
.pill-list li { border:1px solid var(--border); border-radius:999px; padding:1px 7px; font-size:11px; }
iframe.preview-frame { width:100%; height:360px; border:1px solid var(--border); border-radius:8px; background:#000; }
.frame-compare { display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:10px; }
@media (max-width: 900px) { .studio-layout { grid-template-columns:1fr; } aside.sidebar { position:static; max-height:none; } }
`;
}

function renderTree(snapshot: StudioWorkspaceSnapshot): string {
  const { scenes, assets, data } = snapshot.tree;
  const assetGroups = new Map<string, typeof assets>();
  for (const asset of assets) {
    const list = assetGroups.get(asset.kind) ?? [];
    list.push(asset);
    assetGroups.set(asset.kind, list);
  }
  const assetHtml = [...assetGroups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([kind, list]) =>
        `<details><summary>${escapeHtml(kind)} (${list.length})</summary><ul>${list
          .map(
            (asset) =>
              `<li><a href="${attr(asset.url)}">${escapeHtml(asset.path)}</a> <span class="muted">${asset.bytes !== undefined ? formatBytes(asset.bytes) : ""}</span></li>`,
          )
          .join("")}</ul></details>`,
    )
    .join("");

  return `<aside class="sidebar" data-panel="tree">
<h2>Дерево</h2>
<h3>Сцены (${scenes.length})</h3>
<ul>${scenes
    .map(
      (scene) =>
        `<li><a href="#scene-${attr(scene.id)}">${escapeHtml(scene.kind)}:${escapeHtml(scene.id)}</a> <span class="muted">${escapeHtml(scene.title ?? "")}</span></li>`,
    )
    .join("")}</ul>
<h3>Ассеты (${assets.length})</h3>
${assetHtml || '<p class="muted">Нет ассетов</p>'}
<h3>Данные</h3>
<ul>
<li><a href="#editor-palettes">Палитры (${data.palettes.length})</a></li>
<li><a href="#editor-texts">Тексты (${data.texts.length})</a></li>
<li><a href="#editor-sprites">Спрайты (${data.sprites.length})</a></li>
<li><a href="#editor-levels">Уровни (${data.levels.length})</a></li>
<li><a href="#editor-sound">Звук (${data.sound.tracks.length} треков, ${data.sound.sfx.length} SFX)</a></li>
<li><a href="#inspector-entities">Сущности (${snapshot.entities.length})</a></li>
<li><a href="#panel-timeline">Timeline (${snapshot.timeline.traces.length} трасс)</a></li>
<li><a href="#panel-frame-diff">Diff кадров (${snapshot.preview.frameFiles.length} PNG)</a></li>
<li><a href="#panel-conflicts">Конфликты (${snapshot.conflicts.unresolved.length}) и регрессии (${snapshot.regressions.length})</a></li>
<li><a href="#panel-logic">Логика и регрессия (${snapshot.logic.scenarios.length} сценариев)</a></li>
<li><a href="#data-logic">Функции (${data.logic.length})</a></li>
${data.gameplay ? `<li><a href="#data-gameplay">Gameplay (${data.gameplay.entities.length} сущностей, ${data.gameplay.tables.length} таблиц)</a></li>` : ""}
</ul>
</aside>`;
}

function renderPaletteEditor(snapshot: StudioWorkspaceSnapshot): string {
  if (snapshot.tree.data.palettes.length === 0) {
    return `<section class="panel" id="editor-palettes" data-editor="palette"><h2>Редактор палитр</h2><p class="muted">Палитр нет.</p></section>`;
  }
  const cards = snapshot.tree.data.palettes
    .map((palette) => {
      const lines = palette.lines
        .map((line, lineIndex) => {
          const swatches = line
            .map((color, index) => {
              const id = `${palette.id}-${lineIndex}-${index}`;
              return `<span class="swatch-wrap"><form class="inline-form" data-edit-type="palette-color" data-palette-id="${attr(palette.id)}" data-line="${lineIndex}" data-index="${index}"><input type="color" id="palette-${attr(id)}" name="color" value="${attr(color)}" aria-label="${attr(id)}"><button class="button small" type="submit">OK</button></form><label class="mono" for="palette-${attr(id)}">${escapeHtml(color)}</label></span>`;
            })
            .join("");
          return `<div class="swatch-row" data-line="${lineIndex}">${swatches}</div>`;
        })
        .join("");
      return `<article class="card" id="palette-${attr(palette.id)}">
<h3>${escapeHtml(palette.id)}</h3>
<img class="preview small" src="${attr(palette.previewUrl)}" data-hot-preview data-base-url="${attr(palette.previewUrl)}" alt="palette ${attr(palette.id)}">
${lines}
</article>`;
    })
    .join("");
  return `<section class="panel" id="editor-palettes" data-editor="palette"><h2>Редактор палитр</h2><p class="muted">Цвета палитр меняются слоем Project data; Base Pack не изменяется.</p><div class="grid">${cards}</div></section>`;
}

function renderTextsEditor(snapshot: StudioWorkspaceSnapshot): string {
  const { fonts, texts } = snapshot.tree.data;
  if (texts.length === 0) {
    return `<section class="panel" id="editor-texts" data-editor="text"><h2>Редактор текстов</h2><p class="muted">Таблица texts пуста (нужен <code>remake.texts</code> и повторный <code>extract-all</code>).</p></section>`;
  }
  const fontInfo = fonts
    .map(
      (font) =>
        `<li><span class="mono">${escapeHtml(font.id)}</span> · ${font.width}×${font.height} · glyphs ${font.glyphCount} (firstChar ${font.firstChar}) · advance ${font.advance} · lineHeight ${font.lineHeight} · <span class="mono">${escapeHtml(font.asset)}</span></li>`,
    )
    .join("");
  const cards = texts
    .map(
      (entry) => `<article class="card" id="text-${attr(entry.id)}">
<h3 class="mono">${escapeHtml(entry.id)} <span class="muted">${escapeHtml(entry.address ?? "")}</span></h3>
<img class="preview small" src="${attr(entry.previewUrl)}" data-hot-preview data-base-url="${attr(entry.previewUrl)}" alt="text ${attr(entry.id)}">
<form class="inline-form" data-edit-type="text-value" data-text-id="${attr(entry.id)}">
<label class="field">text <textarea name="text" rows="2" style="min-width:260px">${escapeHtml(entry.text)}</textarea></label>
<button class="button small" type="submit">Сохранить текст</button>
</form>
</article>`,
    )
    .join("");
  return `<section class="panel" id="editor-texts" data-editor="text"><h2>Редактор текстов</h2>
<p class="muted">Строки таблицы <code>texts</code> (ID + исходный адрес ROM + текст) правятся слоем Project <code>data</code>; рендер — шрифтом игры (<code>fonts[]</code>), Base Pack не изменяется.</p>
${fontInfo ? `<p class="muted">Шрифт игры:</p><ul>${fontInfo}</ul>` : '<p class="muted">Шрифт игры не задан.</p>'}
<div class="grid">${cards}</div>
</section>`;
}

function renderSpriteEditor(snapshot: StudioWorkspaceSnapshot): string {
  if (snapshot.tree.data.sprites.length === 0) {
    return `<section class="panel" id="editor-sprites" data-editor="sprite"><h2>Редактор спрайтов</h2><p class="muted">Спрайтов нет.</p></section>`;
  }
  const cards = snapshot.tree.data.sprites
    .map((sprite) => {
      const atlas = sprite.atlas;
      const frames = atlas
        ? atlas.frames
            .map(
              (frame) => `<details><summary>${escapeHtml(frame.id)} (${frame.width}×${frame.height} @ ${frame.x},${frame.y})</summary>
<form class="inline-form" data-edit-type="sprite-frame" data-sprite-id="${attr(sprite.id)}" data-frame-id="${attr(frame.id)}">
<label class="field">x <input type="number" name="x" value="${frame.x}" min="0"></label>
<label class="field">y <input type="number" name="y" value="${frame.y}" min="0"></label>
<label class="field">w <input type="number" name="width" value="${frame.width}" min="1"></label>
<label class="field">h <input type="number" name="height" value="${frame.height}" min="1"></label>
<label class="field">ox <input type="number" name="originX" value="${frame.originX}"></label>
<label class="field">oy <input type="number" name="originY" value="${frame.originY}"></label>
<button class="button small" type="submit">Сохранить кадр</button>
</form></details>`,
            )
            .join("")
        : '<p class="muted">Атлас не загружен</p>';
      const animations = atlas
        ? Object.entries(atlas.animations)
            .map(
              ([name, animation]) =>
                `<div><strong>${escapeHtml(name)}</strong> (loop: ${animation.loop ? "true" : "false"}): ${animation.frames
                  .map(
                    (entry, frameIndex) =>
                      `<form class="inline-form" data-edit-type="sprite-animation-duration" data-sprite-id="${attr(sprite.id)}" data-animation="${attr(name)}" data-frame-index="${frameIndex}"><span class="mono">${escapeHtml(entry.frame)}</span><input type="number" name="durationMs" value="${entry.durationMs}" min="1" step="1"><button class="button small" type="submit">OK</button></form>`,
                  )
                  .join(" ")}</div>`,
            )
            .join("")
        : "";
      return `<article class="card" id="sprite-${attr(sprite.id)}">
<h3>${escapeHtml(sprite.id)}</h3>
<img class="preview" src="${attr(sprite.imageUrl)}" alt="sprite ${attr(sprite.id)}">
${sprite.warnings.length > 0 ? `<p class="muted">${sprite.warnings.map(escapeHtml).join("; ")}</p>` : ""}
<form class="inline-form" data-edit-type="sprite-properties" data-sprite-id="${attr(sprite.id)}" data-current-palette="${attr(sprite.paletteId ?? "")}">
<label class="field">paletteId <input class="wide" type="text" name="paletteId" value="${attr(sprite.paletteId ?? "")}"></label>
<label class="field">width <input type="number" name="width" value="${sprite.width}" min="1"></label>
<label class="field">height <input type="number" name="height" value="${sprite.height}" min="1"></label>
<label class="field">animations <input class="wide" type="text" name="animations" value="${attr(sprite.animations.join(", "))}"></label>
<button class="button small" type="submit">Сохранить свойства</button>
</form>
<h4>Кадры</h4>${frames}
<h4>Анимации</h4>${animations}
</article>`;
    })
    .join("");
  return `<section class="panel" id="editor-sprites" data-editor="sprite"><h2>Редактор спрайтов</h2><p class="muted">Свойства спрайта — слой data, кадры и длительности анимаций — слой assets (metadata JSON).</p><div class="grid">${cards}</div></section>`;
}

function renderLevelEditor(snapshot: StudioWorkspaceSnapshot): string {
  if (snapshot.tree.data.levels.length === 0) {
    return `<section class="panel" id="editor-levels" data-editor="level"><h2>Редактор уровней</h2><p class="muted">Уровней нет.</p></section>`;
  }
  const cards = snapshot.tree.data.levels
    .map((level) => {
      const layerOptions = level.layers
        .map(
          (layer, index) =>
            `<option value="${index}">${index}: ${escapeHtml(layer.id)} (${escapeHtml(layer.role)}, ${layer.width}×${layer.height})</option>`,
        )
        .join("");
      const levelPalette = level.paletteLines
        .map(
          (line, lineIndex) =>
            `<div class="swatch-row">${line
              .map(
                (color, index) =>
                  `<span class="swatch-wrap"><form class="inline-form" data-edit-type="level-palette-color" data-level-id="${attr(level.id)}" data-line="${lineIndex}" data-index="${index}"><input type="color" name="color" value="${attr(color)}"><button class="button small" type="submit">OK</button></form><span class="mono">${escapeHtml(color)}</span></span>`,
              )
              .join("")}</div>`,
        )
        .join("");
      const layersInfo = level.layers
        .map(
          (layer, index) =>
            `<li>#${index} ${escapeHtml(layer.id)} · ${escapeHtml(layer.role)} · ${layer.width}×${layer.height} · scroll ${layer.scroll.factorX}/${layer.scroll.factorY}${layer.words ? ` · words ${layer.words.length}` : ""}</li>`,
        )
        .join("");
      return `<article class="card" id="level-${attr(level.id)}">
<h3>${escapeHtml(level.id)} <span class="muted">${escapeHtml(level.title ?? "")}</span></h3>
<p class="muted">Тайлы ${level.widthTiles}×${level.heightTiles} по ${level.tileWidth}×${level.tileHeight}px, тайлов: ${level.tileCount}</p>
<img class="preview" src="${attr(level.previewUrl)}" data-hot-preview data-base-url="${attr(level.previewUrl)}" alt="level ${attr(level.id)}">
<ul>${layersInfo}</ul>
<form class="inline-form" data-edit-type="level-cell" data-level-id="${attr(level.id)}">
<label class="field">слой <select name="layerIndex">${layerOptions}</select></label>
<label class="field">x <input type="number" name="x" value="0" min="0" max="511"></label>
<label class="field">y <input type="number" name="y" value="0" min="0" max="511"></label>
<label class="field">word <input type="number" name="word" value="0" min="0" max="65535"></label>
<button class="button small" type="submit">Записать тайл</button>
</form>
<form class="inline-form" data-edit-type="level-tile-pixel" data-level-id="${attr(level.id)}">
<label class="field">тайл <input type="number" name="tileIndex" value="0" min="0" max="${level.tileCount - 1}"></label>
<label class="field">x <input type="number" name="x" value="0" min="0" max="${level.tileWidth - 1}"></label>
<label class="field">y <input type="number" name="y" value="0" min="0" max="${level.tileHeight - 1}"></label>
<label class="field">цвет <input type="number" name="colorIndex" value="1" min="0" max="15"></label>
<button class="button small" type="submit">Записать пиксель тайла</button>
</form>
<form class="inline-form" data-edit-type="level-spawn" data-level-id="${attr(level.id)}">
<label class="field">spawn x <input type="number" name="x" value="${level.spawn?.x ?? 0}"></label>
<label class="field">spawn y <input type="number" name="y" value="${level.spawn?.y ?? 0}"></label>
<button class="button small" type="submit">Сохранить spawn</button>
</form>
<h4>Палитра уровня</h4>${levelPalette}
</article>`;
    })
    .join("");
  return `<section class="panel" id="editor-levels" data-editor="level"><h2>Редактор уровней</h2><p class="muted">Правки тайлов/палитры/spawn меняют JSON-ассет уровня через слой data; предпросмотр обновляется hot reload.</p><div class="grid">${cards}</div></section>`;
}

function renderSoundEditor(snapshot: StudioWorkspaceSnapshot): string {
  const sound = snapshot.tree.data.sound;
  if (sound.tracks.length === 0 && sound.sfx.length === 0 && sound.bindings.length === 0) {
    return `<section class="panel" id="editor-sound" data-editor="sound"><h2>Редактор звука</h2><p class="muted">Звуковых данных нет.</p></section>`;
  }
  const soundResourceIds = [
    ...sound.tracks.map((track) => `track:${track.id}`),
    ...sound.sfx.map((event) => `sfx:${event.id}`),
  ];
  const bindingDatalist = `<datalist id="studio-sound-resource-ids">${soundResourceIds
    .map((id) => `<option value="${attr(id)}"></option>`)
    .join("")}</datalist>`;
  const bindingKindOptions = (selected: string) =>
    ["sound"]
      .map((kind) => `<option value="${attr(kind)}"${kind === selected ? " selected" : ""}>${escapeHtml(kind)}</option>`)
      .join("");
  const bindingsList = sound.bindings
    .map(
      (binding) => `<article class="card" id="binding-${attr(binding.id)}">
<h3>${escapeHtml(binding.id)}</h3>
<p class="muted">${escapeHtml(binding.kind)} · ${escapeHtml(binding.targetId)} → ${escapeHtml(binding.sourceId)}</p>
<form class="inline-form" data-edit-type="binding-set" data-binding-id="${attr(binding.id)}">
<input type="hidden" name="bindingId" value="${attr(binding.id)}">
<label class="field">kind <select name="kind">${bindingKindOptions(binding.kind)}</select></label>
<label class="field">targetId <input class="wide" type="text" name="targetId" list="studio-sound-resource-ids" value="${attr(binding.targetId)}"></label>
<label class="field">sourceId <input class="wide" type="text" name="sourceId" list="studio-sound-resource-ids" value="${attr(binding.sourceId)}"></label>
<label class="field">description <input class="wide" type="text" name="description" value="${attr(binding.description ?? "")}"></label>
<button class="button small" type="submit">OK</button>
</form>
<form class="inline-form" data-edit-type="binding-remove" data-binding-id="${attr(binding.id)}">
<button class="button small" type="submit">Удалить binding</button>
</form>
</article>`,
    )
    .join("");
  const newBindingForm = `<article class="card" id="binding-new">
<h3>Новая/обновляемая привязка (слой bindings)</h3>
<form class="inline-form" data-edit-type="binding-set">
<label class="field">bindingId <input class="wide" type="text" name="bindingId" value="binding:sound-map" required></label>
<label class="field">kind <select name="kind">${bindingKindOptions("sound")}</select></label>
<label class="field">targetId <input class="wide" type="text" name="targetId" list="studio-sound-resource-ids" placeholder="track:..." required></label>
<label class="field">sourceId <input class="wide" type="text" name="sourceId" list="studio-sound-resource-ids" placeholder="track:..." required></label>
<label class="field">description <input class="wide" type="text" name="description"></label>
<button class="button small" type="submit">Сохранить</button>
</form>
</article>`;
  const tracks = sound.tracks
    .map(
      (track) => `<article class="card" id="track-${attr(track.id)}">
<h3>${escapeHtml(track.id)}</h3>
<p class="muted">${escapeHtml(track.format)} · ${escapeHtml(track.asset)}${track.durationSeconds !== undefined ? ` · ${track.durationSeconds}s` : ""}</p>
<audio controls preload="none" src="${attr(track.url)}"></audio>
<form class="inline-form" data-edit-type="track-title" data-track-id="${attr(track.id)}">
<label class="field">title <input class="wide" type="text" name="title" value="${attr(track.title ?? "")}"></label>
<button class="button small" type="submit">OK</button>
</form>
<form class="inline-form" data-edit-type="track-loop" data-track-id="${attr(track.id)}">
<label class="field">loop <select name="loop"><option value=""${track.loop === undefined ? " selected" : ""}>не задано</option><option value="true"${track.loop === true ? " selected" : ""}>true</option><option value="false"${track.loop === false ? " selected" : ""}>false</option></select></label>
<button class="button small" type="submit">OK</button>
</form>
<form class="inline-form" data-edit-type="track-duration" data-track-id="${attr(track.id)}">
<label class="field">durationSec <input type="number" name="durationSeconds" value="${track.durationSeconds ?? ""}" min="0" step="0.01"></label>
<button class="button small" type="submit">OK</button>
</form>
</article>`,
    )
    .join("");
  const eventsList = (events: typeof sound.sfx, label: string) =>
    events.length === 0
      ? ""
      : `<h4>${label}</h4><ul>${events
          .map(
            (event) =>
              `<li>${escapeHtml(event.id)} · ${escapeHtml(event.format ?? "")} · <a href="${attr(event.url)}">${escapeHtml(event.asset)}</a></li>`,
          )
          .join("")}</ul>`;
  return `<section class="panel" id="editor-sound" data-editor="sound"><h2>Редактор звука</h2>
${sound.soundBank ? `<p class="muted">SoundBank: <a href="${attr(sound.soundBank.url)}">${escapeHtml(sound.soundBank.asset)}</a></p>` : ""}
${bindingDatalist}
<div class="grid">${tracks}</div>
${eventsList(sound.sfx, "SFX")}${eventsList(sound.patches, "Патчи")}
<h3>Привязки звука (слой bindings)</h3>
<p class="muted">Подмена track/sfx на воспроизведении без изменения событий логики; правка хранится в Project-слое bindings.</p>
<div class="grid">${bindingsList}${newBindingForm}</div>
</section>`;
}

function renderEntityInspector(snapshot: StudioWorkspaceSnapshot): string {
  if (snapshot.entities.length === 0) {
    return `<section class="panel" id="inspector-entities" data-panel="entities"><h2>Инспектор сущностей</h2><p class="muted">Сущностей не найдено (нет разметки и gameplay.entities).</p></section>`;
  }
  const cards = snapshot.entities
    .map(
      (entity) => `<article class="card" id="entity-${attr(entity.id)}" data-entity-id="${attr(entity.id)}">
<h3>${escapeHtml(entity.name ?? entity.id)} <span class="muted">${escapeHtml(entity.id)}</span></h3>
<p>${statusBadge(entity.kind)} ${entity.gameplayType ? `<span class="badge">gameplay:${escapeHtml(entity.gameplayType)}</span>` : ""} ${entity.confidence ? `<span class="badge">confidence:${escapeHtml(entity.confidence)}</span>` : ""}</p>
<p class="muted">${escapeHtml(entity.description ?? "")}</p>
<table><tbody>
<tr><th>sprite</th><td>${escapeHtml(entity.spriteId ?? "—")}${entity.resolvedSpriteId && entity.resolvedSpriteId !== entity.spriteId ? ` → ${escapeHtml(entity.resolvedSpriteId)}` : ""}</td></tr>
<tr><th>address</th><td>${entity.address ? mono(entity.address) : "—"}${entity.sizeBytes ? ` (${entity.sizeBytes} байт)` : ""}</td></tr>
<tr><th>stats</th><td>${Object.keys(entity.stats).length > 0 ? mono(JSON.stringify(entity.stats)) : "—"}</td></tr>
${entity.speed !== undefined || entity.attackRange !== undefined || entity.width !== undefined ? `<tr><th>params</th><td>${escapeHtml([entity.speed !== undefined ? `speed=${entity.speed}` : "", entity.attackRange !== undefined ? `attackRange=${entity.attackRange}` : "", entity.width !== undefined ? `size=${entity.width}×${entity.height ?? "?"}` : ""].filter(Boolean).join(" "))}</td></tr>` : ""}
</tbody></table>
${entity.fields.length > 0 ? `<h4>Поля памяти</h4><table><thead><tr><th>name</th><th>offset</th><th>size</th><th>type</th></tr></thead><tbody>${entity.fields.map((field) => `<tr><td>${escapeHtml(field.name)}</td><td>${field.offset}</td><td>${field.size}</td><td>${escapeHtml(field.type)}</td></tr>`).join("")}</tbody></table>` : ""}
${entity.placements.length > 0 ? `<h4>Размещения</h4><ul>${entity.placements.map((placement) => `<li>${escapeHtml(placement.id ?? "?")} @ (${placement.x},${placement.y}) ${Object.keys(placement.stats).length > 0 ? mono(JSON.stringify(placement.stats)) : ""}</li>`).join("")}</ul>` : ""}
${entity.sceneRefs.length > 0 ? `<h4>Сцены</h4><ul>${entity.sceneRefs.map((ref) => `<li>${escapeHtml(ref.sceneId)}: sprite ${escapeHtml(ref.spriteId)}${ref.animation ? `/${escapeHtml(ref.animation)}` : ""} @ (${ref.x},${ref.y})</li>`).join("")}</ul>` : ""}
${entity.bindings.length > 0 ? `<h4>Привязки</h4><ul>${entity.bindings.map((binding) => `<li>${escapeHtml(binding.id)}: ${escapeHtml(binding.kind)}${binding.targetId ? ` ${escapeHtml(binding.targetId)}` : ""}${binding.sourceId ? ` → ${escapeHtml(binding.sourceId)}` : ""}${binding.role ? ` role=${escapeHtml(binding.role)}` : ""}${binding.access ? ` access=${escapeHtml(binding.access)}` : ""}${binding.address ? ` @ ${escapeHtml(binding.address)}` : ""}</li>`).join("")}</ul>` : ""}
${entity.evidence.length > 0 ? `<h4>Evidence</h4><ul class="pill-list">${entity.evidence.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
</article>`,
    )
    .join("");
  return `<section class="panel" id="inspector-entities" data-panel="entities"><h2>Инспектор сущностей (${snapshot.entities.length})</h2><div class="grid">${cards}</div></section>`;
}

function renderSegments(segments: StudioWorkspaceSnapshot["timeline"]["traces"][number]["segments"]): string {
  if (segments.length === 0) return '<p class="muted">Нет сегментов</p>';
  const bar = segments
    .map((segment, index) => {
      const cls = `seg-${"abcd"[index % 4]}`;
      return `<span class="${cls}" style="flex:${Math.max(1, segment.frames)}" title="кадры ${segment.startFrame}–${segment.endFrame}: input ${segment.input} (${escapeHtml(segment.buttons.join("+") || "—")})"></span>`;
    })
    .join("");
  const rows = segments
    .map(
      (segment) =>
        `<tr><td>${segment.index}</td><td>${segment.startFrame}–${segment.endFrame}</td><td>${segment.frames}</td><td class="mono">0x${segment.input.toString(16).padStart(3, "0")}</td><td>${escapeHtml(segment.buttons.join("+") || "—")}</td></tr>`,
    )
    .join("");
  return `<div class="timeline-bar" role="img" aria-label="timeline input">${bar}</div><table><thead><tr><th>#</th><th>кадры</th><th>длина</th><th>input</th><th>кнопки</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderTimeline(snapshot: StudioWorkspaceSnapshot): string {
  const timeline = snapshot.timeline;
  const traces = timeline.traces
    .map(
      (trace) => `<article class="card" id="trace-${attr(trace.id)}">
<h3>${escapeHtml(trace.id)} <span class="badge">${escapeHtml(trace.kind)}</span></h3>
<p class="muted">${escapeHtml(trace.description ?? "")} · кадров: ${trace.totalFrames} · шагов: ${trace.steps ?? trace.totalFrames} · hash ${escapeHtml(trace.hash)}</p>
${renderSegments(trace.segments)}
</article>`,
    )
    .join("");
  const runtime = timeline.runtime
    ? `<article class="card" id="runtime-timeline">
<h3>Демо-прогон Runtime</h3>
<p class="muted">кадров: ${timeline.runtime.totalFrames} · финальная фаза: ${escapeHtml(timeline.runtime.finalPhase)}${timeline.runtime.stoppedEarly ? " · остановлен по терминальной фазе" : ""}</p>
${renderSegments(timeline.runtime.script)}
${
  timeline.runtime.milestones.length > 0
    ? `<table><thead><tr><th>кадр</th><th>тип</th><th>событие</th></tr></thead><tbody>${timeline.runtime.milestones
        .map(
          (milestone) =>
            `<tr><td>${milestone.frame}</td><td>${escapeHtml(milestone.kind)}</td><td class="mono">${escapeHtml(milestone.label)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : '<p class="muted">Событий в демо-прогоне не было.</p>'
}
</article>`
    : '<p class="muted">Демо-прогон Runtime недоступен.</p>';
  const events =
    timeline.events.length > 0
      ? `<table><thead><tr><th>id</th><th>name</th><th>kind</th><th>target</th><th>address</th></tr></thead><tbody>${timeline.events
          .map(
            (event) =>
              `<tr><td class="mono">${escapeHtml(event.id)}</td><td>${escapeHtml(event.name)}</td><td>${escapeHtml(event.kind)}</td><td class="mono">${escapeHtml(event.targetId ?? "—")}</td><td class="mono">${escapeHtml(event.address ?? "—")}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : '<p class="muted">Событий разметки нет.</p>';
  const hooks =
    timeline.hooks.length > 0
      ? `<table><thead><tr><th>id</th><th>point</th><th>kind</th><th>signature</th></tr></thead><tbody>${timeline.hooks
          .map(
            (hook) =>
              `<tr><td class="mono">${escapeHtml(hook.id)}</td><td class="mono">${escapeHtml(hook.point)}</td><td>${escapeHtml(hook.kind)}</td><td class="mono">${escapeHtml(hook.signature ?? "—")}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : '<p class="muted">Точек-хуков нет.</p>';
  return `<section class="panel" id="panel-timeline" data-panel="timeline"><h2>Timeline трасс</h2>
${traces || '<p class="muted">В Base Pack нет трасс; показан демо-прогон Runtime.</p>'}
${runtime}
<h3>События разметки</h3>${events}
<h3>Точки-хуки</h3>${hooks}
</section>`;
}

function renderFrameDiffPanel(params: StudioPageParams): string {
  const { snapshot, frameDiff, selectedLeft, selectedRight } = params;
  const files = snapshot.preview.frameFiles;
  const options = (selected?: string) =>
    files
      .map(
        (file) =>
          `<option value="${attr(file)}"${selected === file ? " selected" : ""}>${escapeHtml(file)}</option>`,
      )
      .join("");
  const diffHtml = frameDiff
    ? `<div data-diff-result>
<p data-diff-summary="true">${frameDiff.stats.equal ? "Кадры совпадают" : `Отличий: ${frameDiff.stats.differingPixels} / ${frameDiff.stats.totalPixels}`} (ratio ${frameDiff.stats.differingRatio.toFixed(4)}, max Δ ${frameDiff.stats.maxChannelDelta}${frameDiff.stats.bbox ? `, bbox ${frameDiff.stats.bbox.width}×${frameDiff.stats.bbox.height} @ ${frameDiff.stats.bbox.x},${frameDiff.stats.bbox.y}` : ""})</p>
<div class="frame-compare">
<figure><figcaption>${escapeHtml(frameDiff.left)}</figcaption><img class="preview" data-diff-left src="${attr(frameDiff.leftDataUrl ?? "")}" alt="left frame"></figure>
<figure><figcaption>${escapeHtml(frameDiff.right)}</figcaption><img class="preview" data-diff-right src="${attr(frameDiff.rightDataUrl ?? "")}" alt="right frame"></figure>
<figure><figcaption>diff</figcaption><img class="preview" src="${attr(frameDiff.diffDataUrl)}" alt="frame diff"></figure>
</div>
</div>`
    : `<div data-diff-result><p class="muted">Выберите два PNG-кадра (${files.length} найдено) и нажмите «Сравнить».</p></div>`;
  return `<section class="panel" id="panel-frame-diff" data-panel="frame-diff"><h2>Diff кадров</h2>
<form class="inline-form" method="get" action="${attr(studioUrl(snapshot.game))}#panel-frame-diff" data-diff-form>
<label class="field">left <select name="left">${options(selectedLeft)}</select></label>
<label class="field">right <select name="right">${options(selectedRight)}</select></label>
<button class="button" type="submit">Сравнить</button>
</form>
${diffHtml}
</section>`;
}

function renderPublishPanel(snapshot: StudioWorkspaceSnapshot): string {
  const game = encodeURIComponent(snapshot.game);
  const web = snapshot.preview.web;
  return `<section class="panel" id="panel-publish" data-panel="publish"><h2>Публикация</h2>
<p class="muted">Сборка модифицированной игры одной кнопкой: «Base Pack + Project» → <code>remake/web/{{index.html, runtime.js, build.json}}</code> без Node и сети в готовой сборке. Правовой контур: ROM и производные (Base Pack, точное ядро, ROM-образ, рекомпилированный код) — только локально; публикуется проект-ремейк без производных ROM либо пользовательская сборка из своего ROM (явный выбор ниже). Экспорт проекта сохраняет только JSON-слои (<code>remake/project-export.json</code>) отдельно от базы — без байтов базовых ассетов и ROM-образа.</p>
<div class="two-col">
<article class="card">
<h3>Собрать и опубликовать</h3>
<form data-publish-form action="/studio/${attr(game)}/api/publish" method="post">
<label class="field" style="display:block;margin-bottom:8px">Правовой режим<br><select name="mode" style="width:100%"><option value="remake-project">Проект-ремейк (без ROM-образа и точного ядра)</option><option value="own-rom-build">Сборка из своего ROM (точная копия; подтверждаю свой ROM)</option></select></label>
<button class="button" type="submit">Опубликовать игру</button>
</form>
<p class="muted" style="margin-top:8px">${web.present ? `Текущая сборка: <a href="${attr(web.url)}" target="_blank" rel="noopener">${escapeHtml(web.url)}</a>${web.withinBudget === false ? " — <strong>вне бюджета</strong>" : ""}` : "Сборка ещё не создана."}</p>
</article>
<article class="card">
<h3>Экспортировать проект</h3>
<form data-export-project-form action="/studio/${attr(game)}/api/export-project" method="post">
<button class="button" type="submit">Экспортировать JSON-слои</button>
</form>
<p class="muted" style="margin-top:8px">Только слои Project (<code>assets/data/bindings/hooks/overrides/patches/new</code>) и ссылка на базу; база и её ассеты не копируются.</p>
</article>
</div>
<div data-publish-result><p class="muted">Результат публикации/экспорта появится здесь.</p></div>
</section>`;
}

function renderAssistantPanel(snapshot: StudioWorkspaceSnapshot): string {
  return `<section class="panel" id="panel-assistant" data-panel="assistant"><h2>ИИ-ассистент Studio</h2>
<p class="muted">Ассистент видит только Base Pack, разметку и Mod SDK v0 (без ROM и файлов). Каждое предложенное изменение применяется к Project и подтверждается детерминированным headless-прогоном; отклонённые правки не сохраняются. Нужна настроенная модель (<code>OPENAI_API_KEY</code> у сервера Studio).</p>
<form data-assistant-form action="/studio/${attr(encodeURIComponent(snapshot.game))}/api/assistant" method="post">
<label class="field" style="display:block;margin-bottom:8px">Запрос<br><textarea name="prompt" rows="3" maxlength="4000" style="width:100%;box-sizing:border-box" placeholder="Например: сделай палитру титульного экрана теплее и добавь хук авто-старта"></textarea></label>
<button class="button" type="submit">Предложить и подтвердить</button>
</form>
<div data-assistant-result><p class="muted">Отчёт ассистента появится здесь: сообщение, статусы действий и headless-прогон.</p></div>
</section>`;
}

function renderPreviewPanel(snapshot: StudioWorkspaceSnapshot): string {
  const web = snapshot.preview.web;
  const hotLevels = snapshot.tree.data.levels
    .map(
      (level) =>
        `<figure style="margin:0"><figcaption class="mono">${escapeHtml(level.id)}</figcaption><img class="preview" src="${attr(level.previewUrl)}" data-hot-preview data-base-url="${attr(level.previewUrl)}" alt="level preview ${attr(level.id)}"></figure>`,
    )
    .join("");
  const hotPalettes = snapshot.tree.data.palettes
    .map(
      (palette) =>
        `<figure style="margin:0"><figcaption class="mono">${escapeHtml(palette.id)}</figcaption><img class="preview small" src="${attr(palette.previewUrl)}" data-hot-preview data-base-url="${attr(palette.previewUrl)}" alt="palette preview ${attr(palette.id)}"></figure>`,
    )
    .join("");
  const frame = web.present
    ? `<iframe class="preview-frame" title="remake preview" src="${attr(web.url)}" data-preview-frame data-base-src="${attr(web.url)}"></iframe>`
    : `<p class="muted">Статическая сборка <code>remake/web/index.html</code> ещё не создана. Выполните <code>node dist/index.js build-remake ${escapeHtml(snapshot.game)}</code> — предпросмотр подхватится hot reload.</p>`;
  return `<section class="panel" id="panel-preview" data-panel="preview"><h2>Предпросмотр и hot reload</h2>
<p class="muted">Revision: <code data-revision-badge>${escapeHtml(snapshot.revision.slice(0, 12))}</code> · опрос каждые ${escapeHtml(snapshot.preview.hotReload.intervalMs)} мс · при изменении проекта/сборки iframe и preview-изображения перезагружаются без перезагрузки редактора.</p>
<div class="status-line" data-studio-status role="status">Готово</div>
${frame}
${hotLevels || hotPalettes ? `<h3>Живые превью (обновляются вместе с Project)</h3><div class="grid">${hotLevels}${hotPalettes}</div>` : ""}
</section>`;
}

function renderLogicPanel(snapshot: StudioWorkspaceSnapshot): string {
  const logic = snapshot.logic;
  const scenarios =
    logic.scenarios.length > 0
      ? `<div class="grid">${logic.scenarios
          .map(
            (scenario) =>
              `<article class="card" id="logic-scenario-${attr(scenario.id)}"><h3 class="mono">${escapeHtml(scenario.id)}</h3><p class="muted">кадров: ${scenario.frames} · rules: ${escapeHtml(scenario.rules)} · checkpoint: ${escapeHtml(scenario.checkpoints.join(", ") || "—")}</p></article>`,
          )
          .join("")}</div>`
      : '<p class="muted">В Base Pack нет сценариев openLogic (переэкспортируйте базу с <code>remake.openLogic</code>).</p>';
  const scenarioOptions = logic.scenarios
    .map((scenario) => `<option value="${attr(scenario.id)}">${escapeHtml(scenario.id)}</option>`)
    .join("");
  const regression = `<article class="card" id="logic-regression">
<h3>Регрессия открытой логики «до/после»</h3>
<p class="muted">Прогон сценариев на Base Pack (или прежнем Project) и на текущем Project без оракула/ROM; отчёт показывает изменения состояний checkpoint и регрессии.</p>
<form class="inline-form" data-logic-regression-form>
<label class="field">сценарий <select name="scenarioId"><option value="">все сценарии</option>${scenarioOptions}</select></label>
<button class="button small" type="submit">Прогнать регрессию</button>
</form>
<div data-logic-regression-result><p class="muted">Отчёт регрессии появится здесь.</p></div>
</article>`;

  const conditionForm = (
    missionId: string,
    outcome: "victory" | "defeat",
    condition: { kind: string; value?: number },
  ) =>
    condition.value !== undefined
      ? `<form class="inline-form" data-edit-type="logic-condition-number" data-mission-id="${attr(missionId)}" data-outcome="${outcome}" data-condition-kind="${attr(condition.kind)}"><span class="mono">${escapeHtml(condition.kind)}</span><input type="number" step="1" name="value" value="${condition.value}"><button class="button small" type="submit">OK</button></form>`
      : `<span class="badge">${escapeHtml(condition.kind)}</span>`;

  const missionCards = logic.missions
    .map((mission) => {
      const variables = Object.entries(mission.variables)
        .map(
          ([name, value]) =>
            `<form class="inline-form" data-edit-type="logic-mission-variable" data-mission-id="${attr(mission.id)}" data-name="${attr(name)}"><span class="mono">${escapeHtml(name)}</span><input type="number" step="any" name="value" value="${value}"><button class="button small" type="submit">OK</button></form>`,
        )
        .join(" ");
      const newVariable = `<form class="inline-form" data-edit-type="logic-mission-variable" data-mission-id="${attr(mission.id)}"><span class="muted">+ переменная</span><input type="text" name="name" placeholder="name" required><input type="number" step="any" name="value" placeholder="value"><button class="button small" type="submit">OK</button></form>`;
      const objectives = mission.objectives
        .map((objective) =>
          objective.amount !== undefined
            ? `<form class="inline-form" data-edit-type="logic-objective-amount" data-mission-id="${attr(mission.id)}" data-objective-id="${attr(objective.id)}"><span class="mono">${escapeHtml(objective.id)}</span> (${escapeHtml(objective.conditionKind)}) <input type="number" step="any" name="amount" value="${objective.amount}"><button class="button small" type="submit">OK</button></form>`
            : `<span class="badge">${escapeHtml(objective.id)}: ${escapeHtml(objective.conditionKind)}</span>`,
        )
        .join(" ");
      const victory = mission.victoryConditions
        .map((condition) => conditionForm(mission.id, "victory", condition))
        .join(" ");
      const defeat = mission.defeatConditions
        .map((condition) => conditionForm(mission.id, "defeat", condition))
        .join(" ");
      const scripts = mission.scripts
        .map((script) => {
          const triggerForm =
            script.triggerKind === "time" && script.atMs !== undefined
              ? `<form class="inline-form" data-edit-type="logic-script-value" data-mission-id="${attr(mission.id)}" data-script-id="${attr(script.id)}" data-action-index="0" data-field="atMs"><span class="muted">atMs</span><input type="number" step="1" name="value" value="${script.atMs}"><button class="button small" type="submit">OK</button></form>`
              : `<span class="badge">trigger:${escapeHtml(script.triggerKind)}</span>`;
          const repeatForms = script.repeat
            ? `<form class="inline-form" data-edit-type="logic-script-value" data-mission-id="${attr(mission.id)}" data-script-id="${attr(script.id)}" data-action-index="0" data-field="everyMs"><span class="muted">everyMs</span><input type="number" step="1" name="value" value="${script.repeat.everyMs}"><button class="button small" type="submit">OK</button></form><form class="inline-form" data-edit-type="logic-script-value" data-mission-id="${attr(mission.id)}" data-script-id="${attr(script.id)}" data-action-index="0" data-field="maxRuns"><span class="muted">maxRuns</span><input type="number" step="1" name="value" value="${script.repeat.maxRuns}"><button class="button small" type="submit">OK</button></form>`
            : "";
          const actions = script.actions
            .map((action) => {
              const field =
                action.kind === "setVariable"
                  ? "value"
                  : action.kind === "addResource" || action.kind === "collectResource"
                    ? "amount"
                    : action.kind === "message"
                      ? "text"
                      : undefined;
              if (field === undefined || action.value === undefined) {
                return `<li><span class="mono">${escapeHtml(action.summary)}</span></li>`;
              }
              const input =
                field === "text"
                  ? `<input class="wide" type="text" name="value" value="${attr(action.value)}">`
                  : `<input type="number" step="any" name="value" value="${attr(action.value)}">`;
              return `<li><form class="inline-form" data-edit-type="logic-script-value" data-mission-id="${attr(mission.id)}" data-script-id="${attr(script.id)}" data-action-index="${action.index}" data-field="${field}"><span class="muted">#${action.index} ${escapeHtml(action.kind)}</span>${input}<button class="button small" type="submit">OK</button></form></li>`;
            })
            .join("");
          return `<li class="mono">${escapeHtml(script.id)} ${triggerForm} ${repeatForms}${actions ? `<ul>${actions}</ul>` : ""}</li>`;
        })
        .join("");
      return `<article class="card" id="logic-mission-${attr(mission.id)}"><h3>${escapeHtml(mission.name ?? mission.id)} <span class="muted">${escapeHtml(mission.id)}</span></h3>
<p class="muted">Переменные (пустое значение удаляет):</p>${variables} ${newVariable}
<p class="muted">Цели:</p>${objectives || '<span class="muted">—</span>'}
<p class="muted">Победа:</p>${victory || '<span class="muted">—</span>'}
<p class="muted">Поражение:</p>${defeat || '<span class="muted">—</span>'}
${scripts ? `<p class="muted">Скрипты:</p><ul>${scripts}</ul>` : ""}
</article>`;
    })
    .join("");

  const resources = logic.resources
    .map(
      (resource) =>
        `<article class="card" id="logic-resource-${attr(resource.id)}"><h3 class="mono">${escapeHtml(resource.id)}</h3>
<form class="inline-form" data-edit-type="logic-resource" data-resource-id="${attr(resource.id)}" data-field="initial"><span class="muted">initial</span><input type="number" step="1" name="value" value="${resource.initial}"><button class="button small" type="submit">OK</button></form>
<form class="inline-form" data-edit-type="logic-resource" data-resource-id="${attr(resource.id)}" data-field="max"><span class="muted">max</span><input type="number" step="1" name="value" value="${resource.max ?? ""}"><button class="button small" type="submit">OK</button></form>
</article>`,
    )
    .join("");

  const typeCard = (
    kind: "unit" | "building",
    entry: {
      id: string;
      name?: string;
      hp: number;
      speed?: number;
      attackRange?: number;
      damage?: number;
      armor?: number;
      reloadTicks?: number;
      buildTimeMs: number;
      cost: Record<string, number>;
    },
  ) => {
    const field = (
      name: string,
      value: number | undefined,
      opts: { resource?: string } = {},
    ) => {
      if (value === undefined) return "";
      return `<form class="inline-form" data-edit-type="logic-type-stat" data-kind="${kind}" data-type-id="${attr(entry.id)}" data-field="${name}"${opts.resource !== undefined ? ` data-resource="${attr(opts.resource)}"` : ""}><span class="muted">${escapeHtml(name)}</span><input type="number" step="any" name="value" value="${value}"><button class="button small" type="submit">OK</button></form>`;
    };
    const costs = Object.entries(entry.cost)
      .map(([resource, value]) => field("cost", value, { resource }))
      .join("");
    return `<article class="card" id="logic-${kind}-${attr(entry.id)}"><h3>${escapeHtml(entry.name ?? entry.id)} <span class="muted">${escapeHtml(entry.id)}</span></h3>
${field("hp", entry.hp)}
${kind === "unit" ? field("speed", entry.speed) + field("attackRange", entry.attackRange) : ""}
${field("damage", entry.damage)}${field("armor", entry.armor)}${field("reloadTicks", entry.reloadTicks)}
${field("buildTimeMs", entry.buildTimeMs)}
${costs ? `<p class="muted">cost:</p>${costs}` : ""}
</article>`;
  };
  const units = logic.units.map((unit) => typeCard("unit", unit)).join("");
  const buildings = logic.buildings.map((building) => typeCard("building", building)).join("");

  const overrides = logic.openFunctions
    .map((fn) => {
      const existing = logic.overrides.find(
        (entry) => entry.targetId === fn.id || entry.id === fn.id || entry.name === fn.name,
      );
      return `<article class="card" id="logic-fn-${attr(fn.id)}"><h3 class="mono">${escapeHtml(fn.id)}</h3>
<p class="muted">${escapeHtml(fn.name)}${fn.address ? ` @ ${escapeHtml(fn.address)}` : ""}${existing ? ` · override: ${escapeHtml(existing.id)}` : ""}</p>
<form data-edit-type="logic-override-set" data-target-id="${attr(fn.id)}">
<label class="field" style="display:block">override (TS-функция, слой <code>overrides</code>)<textarea name="code" rows="5" style="width:100%;box-sizing:border-box" placeholder="export function ${escapeHtml(fn.name)}(...args: unknown[]) { return undefined; }"></textarea></label>
<button class="button small" type="submit">Сохранить override</button>
</form>
<form class="inline-form" data-edit-type="logic-override-remove" data-target-id="${attr(fn.id)}"><button class="button small" type="submit">Удалить override</button></form>
</article>`;
    })
    .join("");

  return `<section class="panel" id="panel-logic" data-panel="logic"><h2>Логика и регрессия</h2>
<p class="muted">Правки игровой модели (переменные миссий, цели, таймеры, ресурсы, характеристики, скрипты) сохраняются как автоматически сгенерированный unified diff в слое <code>patches</code> — без ручного редактирования сгенерированного кода. Замены функций сохраняются в слое <code>overrides</code>. Каждая правка логики проверяется регрессией «до/после» по сценариям.</p>
<h3>Сценарии open-logic</h3>${scenarios}
${regression}
<h3>Миссии</h3><div class="grid">${missionCards || '<p class="muted">Игровая модель не загружена.</p>'}</div>
<h3>Ресурсы</h3><div class="grid">${resources || '<p class="muted">Ресурсов нет.</p>'}</div>
<h3>Юниты</h3><div class="grid">${units || '<p class="muted">Юнитов нет.</p>'}</div>
<h3>Здания</h3><div class="grid">${buildings || '<p class="muted">Зданий нет.</p>'}</div>
<h3>Открытые функции и overrides</h3><div class="grid">${overrides || '<p class="muted">Открытых функций нет.</p>'}</div>
</section>`;
}

function renderDataPanels(snapshot: StudioWorkspaceSnapshot): string {
  const data = snapshot.tree.data;
  const scenes = data.palettes.length + data.sprites.length + data.levels.length + data.logic.length;
  const logicRows = data.logic
    .map(
      (fn) =>
        `<tr><td class="mono">${escapeHtml(fn.id ?? fn.key ?? "—")}</td><td>${escapeHtml(fn.name)}</td><td class="mono">${escapeHtml(fn.address ?? "—")}${fn.endAddress ? `..${escapeHtml(fn.endAddress)}` : ""}</td><td>${escapeHtml(fn.implementation ?? "—")}</td><td>${escapeHtml(fn.description ?? "")}</td></tr>`,
    )
    .join("");
  const gameplay = data.gameplay
    ? `<article class="card" id="data-gameplay"><h3>Gameplay</h3>
<p class="muted">сущностей: ${data.gameplay.entities.length}, размещений: ${data.gameplay.placements.length}, таблиц: ${data.gameplay.tables.length}</p>
<table><thead><tr><th>entity</th><th>faction</th><th>sprite</th><th>stats</th></tr></thead><tbody>${data.gameplay.entities
        .map(
          (entity) =>
            `<tr><td>${escapeHtml(entity.id)}${entity.name ? ` (${escapeHtml(entity.name)})` : ""}</td><td>${escapeHtml(entity.faction)}</td><td>${escapeHtml(entity.sprite ?? "—")}</td><td class="mono">${escapeHtml(JSON.stringify(entity.stats))}</td></tr>`,
        )
        .join("")}</tbody></table>
<h4>Таблицы данных</h4>${
      data.gameplay.tables.length > 0
        ? `<table><thead><tr><th>id</th><th>address</th><th>entrySize</th><th>count</th><th>fields</th><th>rows</th></tr></thead><tbody>${data.gameplay.tables
            .map(
              (table) =>
                `<tr><td>${escapeHtml(table.id)}</td><td class="mono">${escapeHtml(table.address)}</td><td>${table.entrySize}</td><td>${table.count}</td><td>${table.fieldCount}</td><td>${table.rowCount}</td></tr>`,
            )
            .join("")}</tbody></table>`
        : '<p class="muted">Таблиц нет.</p>'
    }
<h4>Entry points</h4>${
      data.gameplay.entryPoints.length > 0
        ? `<ul>${data.gameplay.entryPoints.map((entry) => `<li>${escapeHtml(entry.name)} ${entry.address ? mono(entry.address) : ""} ${escapeHtml(entry.description ?? "")}</li>`).join("")}</ul>`
        : '<p class="muted">Нет entry points.</p>'
    }
</article>`
    : "";
  const sceneCards = snapshot.tree.scenes
    .map(
      (scene) =>
        `<article class="card" id="scene-${attr(scene.id)}"><h3>${escapeHtml(scene.kind)}:${escapeHtml(scene.id)}</h3><p class="muted">${escapeHtml(scene.title ?? "")}</p><ul><li>levelId: ${escapeHtml(scene.levelId ?? "—")}</li><li>paletteId: ${escapeHtml(scene.paletteId ?? "—")}</li><li>music: ${escapeHtml(scene.music ?? "—")}</li><li>sprites: ${scene.spriteCount}</li>${scene.backgroundAsset ? `<li>background: ${escapeHtml(scene.backgroundAsset)}</li>` : ""}</ul></article>`,
    )
    .join("");
  return `<section class="panel" id="panel-data" data-panel="data"><h2>Сцены и данные</h2>
${scenes >= 0 ? `<div class="grid">${sceneCards}</div>` : ""}
<article class="card" id="data-logic"><h3>Логика</h3>${logicRows ? `<table><thead><tr><th>id</th><th>name</th><th>address</th><th>implementation</th><th>description</th></tr></thead><tbody>${logicRows}</tbody></table>` : '<p class="muted">Функций нет.</p>'}</article>
${gameplay}
</section>`;
}

function renderConflictsPanel(snapshot: StudioWorkspaceSnapshot): string {
  const conflicts = snapshot.conflicts;
  const conflictRows = conflicts.conflicts
    .map(
      (conflict) =>
        `<tr><td>${escapeHtml(conflict.kind)}</td><td class="mono">${escapeHtml(conflict.targetId)}</td><td class="mono">${escapeHtml(conflict.layerIds.join(", "))}</td><td>${escapeHtml(conflict.resolution)}</td><td>${escapeHtml(conflict.winnerLayerId ?? "—")}</td></tr>`,
    )
    .join("");
  const layerRows = conflicts.layers
    .map(
      (layer) =>
        `<tr><td class="mono">${escapeHtml(layer.id)}</td><td>${escapeHtml(layer.kind)}</td><td>${layer.enabled ? "on" : "off"}</td><td>${layer.order}</td><td>${layer.changes}</td><td>${escapeHtml(layer.version)}</td></tr>`,
    )
    .join("");
  const skippedRows = conflicts.skipped
    .map(
      (entry) =>
        `<tr><td class="mono">${escapeHtml(entry.layerId)}</td><td>${escapeHtml(entry.layerKind)}</td><td class="mono">${escapeHtml(entry.targetId)}</td><td>${escapeHtml(entry.supersededBy ?? "—")}</td></tr>`,
    )
    .join("");
  const regressions = snapshot.regressions
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry.id)}</td><td>${escapeHtml(entry.area)}</td><td>${statusBadge(entry.status)}</td><td>${escapeHtml(entry.detail)}</td></tr>`,
    )
    .join("");
  return `<section class="panel" id="panel-conflicts" data-panel="conflicts"><h2>Конфликты и регрессии</h2>
<h3>Конфликты Project</h3>
<p>Статус: ${conflicts.ok ? statusBadge("pass") : statusBadge("fail")} · проект: ${escapeHtml(conflicts.projectId ?? "не открыт")} · policy: ${escapeHtml(conflicts.onConflict)} · совместимость с базой: ${conflicts.baseCompatible ? statusBadge("pass") : statusBadge("fail")} · неразрешённых: ${conflicts.unresolved.length}</p>
${conflicts.baseErrors.length > 0 ? `<p class="muted">${conflicts.baseErrors.map(escapeHtml).join("; ")}</p>` : ""}
${conflictRows ? `<table><thead><tr><th>kind</th><th>targetId</th><th>layers</th><th>resolution</th><th>winner</th></tr></thead><tbody>${conflictRows}</tbody></table>` : '<p class="muted">Конфликтов нет.</p>'}
<h4>Слои</h4>${layerRows ? `<table><thead><tr><th>id</th><th>kind</th><th>enabled</th><th>order</th><th>changes</th><th>version</th></tr></thead><tbody>${layerRows}</tbody></table>` : '<p class="muted">Слоёв нет.</p>'}
${skippedRows ? `<h4>Пропущенные изменения</h4><table><thead><tr><th>layer</th><th>kind</th><th>target</th><th>supersededBy</th></tr></thead><tbody>${skippedRows}</tbody></table>` : ""}
<h3>Регрессии</h3>
<table><thead><tr><th>id</th><th>area</th><th>status</th><th>detail</th></tr></thead><tbody>${regressions}</tbody></table>
<h3>Паспорт качества: ${escapeHtml(snapshot.quality.grade)}${snapshot.quality.score !== undefined ? ` (${snapshot.quality.score})` : ""}</h3>
${snapshot.quality.gaps.length > 0 ? `<ul>${snapshot.quality.gaps.map((gap) => `<li>${escapeHtml(gap)}</li>`).join("")}</ul>` : ""}
${snapshot.warnings.length > 0 ? `<h4>Предупреждения</h4><ul>${snapshot.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>` : ""}
</section>`;
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Studio</title>
<style>${renderStudioCss()}</style>
</head>
<body>
${body}
</body>
</html>`;
}

export function renderStudioPage(params: StudioPageParams): string {
  const { snapshot } = params;
  const hotReload = snapshot.preview.hotReload;
  const body = `<header class="top">
<a href="/">🎮 AI Genesis Reverser</a>
<span class="crumb">Studio / ${escapeHtml(snapshot.game)}${snapshot.title ? ` — ${escapeHtml(snapshot.title)}` : ""}</span>
<nav>
<a href="#panel-preview">Предпросмотр</a>
<a href="#editor-palettes">Палитры</a>
<a href="#editor-texts">Тексты</a>
<a href="#editor-sprites">Спрайты</a>
<a href="#editor-levels">Уровни</a>
<a href="#editor-sound">Звук</a>
<a href="#inspector-entities">Сущности</a>
<a href="#panel-timeline">Timeline</a>
<a href="#panel-frame-diff">Diff</a>
<a href="#panel-publish">Публикация</a>
<a href="#panel-assistant">Ассистент</a>
<a href="#panel-logic">Логика</a>
<a href="#panel-conflicts">Конфликты</a>
</nav>
<span class="badge">revision <code data-revision-badge>${escapeHtml(snapshot.revision.slice(0, 12))}</code></span>
<a class="button" href="/game/${encodeURIComponent(snapshot.game)}/">Просмотр ассетов</a>
${snapshot.preview.web.present ? `<a class="button" href="${attr(snapshot.preview.web.url)}" target="_blank" rel="noopener">Открыть ремейк</a>` : ""}
</header>
<div class="studio-layout" data-studio-root data-game="${attr(snapshot.game)}" data-current-revision="${attr(snapshot.revision)}" data-poll-url="${attr(hotReload.pollUrl)}" data-state-url="${attr(hotReload.stateUrl)}" data-edit-url="${attr(hotReload.editUrl)}" data-assistant-url="/studio/${encodeURIComponent(snapshot.game)}/api/assistant" data-publish-url="/studio/${encodeURIComponent(snapshot.game)}/api/publish" data-export-project-url="/studio/${encodeURIComponent(snapshot.game)}/api/export-project" data-diff-url="/studio/${encodeURIComponent(snapshot.game)}/api/diff" data-logic-regression-url="/studio/${encodeURIComponent(snapshot.game)}/api/logic-regression" data-interval-ms="${hotReload.intervalMs}">
${renderTree(snapshot)}
<main class="panels">
${renderPreviewPanel(snapshot)}
${renderPaletteEditor(snapshot)}
${renderTextsEditor(snapshot)}
${renderSpriteEditor(snapshot)}
${renderLevelEditor(snapshot)}
${renderSoundEditor(snapshot)}
${renderEntityInspector(snapshot)}
${renderTimeline(snapshot)}
${renderFrameDiffPanel(params)}
${renderPublishPanel(snapshot)}
${renderAssistantPanel(snapshot)}
${renderLogicPanel(snapshot)}
${renderDataPanels(snapshot)}
${renderConflictsPanel(snapshot)}
</main>
</div>
<script src="/studio/studio-client.js" defer></script>`;
  return layout(`Studio — ${snapshot.game}`, body);
}

export interface StudioIndexGame {
  name: string;
  hasBase: boolean;
  hasProject: boolean;
  hasWeb: boolean;
}

export function renderStudioIndexPage(games: StudioIndexGame[]): string {
  const cards = games
    .map(
      (game) => `<article class="card"><h3><a href="${attr(studioUrl(game.name))}">${escapeHtml(game.name)}</a></h3>
<p class="muted">${game.hasBase ? statusBadge("base pack") : statusBadge("нет Base Pack")} ${game.hasProject ? statusBadge("project") : ""} ${game.hasWeb ? statusBadge("web build") : ""}</p>
<p><a class="button" href="${attr(studioUrl(game.name))}">Открыть Studio UI</a></p></article>`,
    )
    .join("");
  const body = `<header class="top"><a href="/">🎮 AI Genesis Reverser</a><span class="crumb">Studio</span><nav><a href="/">Извлечённые ассеты</a></nav></header>
<main class="panels" style="padding:16px;max-width:1200px;margin:0 auto">
<section class="panel"><h1>Studio</h1><p class="muted">Редактор слоёв Project поверх неизменяемой Base Pack: дерево сцен/ассетов/данных, редакторы, инспектор сущностей, timeline трасс, diff кадров, hot reload предпросмотра, конфликты и регрессии.</p>
${games.length > 0 ? `<div class="grid">${cards}</div>` : '<p class="muted">В <code>workspace/extracted/</code> пока нет игр.</p>'}
</section>
</main>`;
  return layout("Studio", body);
}
