import type { StudioManifest } from "./types.js";

export interface FileEntryInfo {
  relPath: string;
  size: number;
}

export interface GameSummary {
  name: string;
  fileCount: number;
  hasManifest: boolean;
  hasReport: boolean;
  /** Remake Pack экспортирован (extracted/<game>/remake/pack.json). */
  hasRemakePack?: boolean;
  /** Статическая сборка ремейка готова (extracted/<game>/remake/web/index.html). */
  hasRemakeWeb?: boolean;
  /** Список файлов обрезан лимитом обхода (показаны не все файлы). */
  filesTruncated?: boolean;
}

export type FilePreview =
  | { kind: "image" }
  | { kind: "palette"; paletteLines: string[][]; prettyJson: string }
  | { kind: "json"; prettyJson: string }
  | { kind: "markdown"; markdown: string }
  | { kind: "text"; text: string }
  | { kind: "midi" }
  | { kind: "binary"; message: string };

/** Экранирует HTML-спецсимволы для безопасной вставки в разметку (принимает любые значения). */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Проверяет, что путь из manifest/файла — безопасный относительный путь внутри каталога игры. */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  const parts = value.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function manifestLink(game: string, relPath: unknown, label?: unknown): string {
  if (relPath === undefined || relPath === null || relPath === "") return "";
  if (!isSafeRelativePath(relPath)) {
    return `<span class="mono" title="${escapeHtml(relPath)}">${escapeHtml(label ?? relPath)}</span>`;
  }
  return `<a href="${viewUrl(game, relPath)}">${escapeHtml(label ?? relPath)}</a>`;
}

function encodeRelPath(relPath: string): string {
  return relPath
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export function gameUrl(game: string): string {
  return `/game/${encodeURIComponent(game)}/`;
}

export function viewUrl(game: string, relPath: string): string {
  return `/view/${encodeURIComponent(game)}/${encodeRelPath(relPath)}`;
}

export function rawUrl(game: string, relPath: string): string {
  return `/raw/${encodeURIComponent(game)}/${encodeRelPath(relPath)}`;
}

/** Локальный предпросмотр статической сборки ремейка (маршрут web-сервера). */
export function remakeUrl(game: string): string {
  return `/remake/${encodeURIComponent(game)}/`;
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return `${Math.trunc(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** Безопасный минимальный Markdown-рендер: сначала экранирует HTML, затем разбирает блоки. */
export function renderMarkdownSafe(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const html: string[] = [];
  let i = 0;

  const renderInline = (text: string): string => {
    let escaped = escapeHtml(text);
    escaped = escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return escaped;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html.push(`<pre class="code"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    if (trimmed === "") {
      i += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^-{3,}$/.test(trimmed)) {
      html.push("<hr>");
      i += 1;
      continue;
    }

    if (trimmed.startsWith("|") && i + 1 < lines.length) {
      const headerCells = splitTableRow(lines[i]);
      const separatorCells = splitTableRow(lines[i + 1]);
      if (
        separatorCells.length === headerCells.length &&
        separatorCells.every((cell) => /^:?-{3,}:?$/.test(cell))
      ) {
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const head = headerCells.map((cell) => `<th>${renderInline(cell)}</th>`).join("");
        const body = rows
          .map((row) => {
            const cells = headerCells.map((_, index) => `<td>${renderInline(row[index] ?? "")}</td>`).join("");
            return `<tr>${cells}</tr>`;
          })
          .join("");
        html.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
        continue;
      }
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !/^(#{1,6})\s+/.test(lines[i].trim()) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].trim().startsWith("|") && i + 1 < lines.length)
    ) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    if (paragraph.length === 0) {
      paragraph.push(trimmed);
      i += 1;
    }
    html.push(`<p>${renderInline(paragraph.join(" "))}</p>`);
  }

  return html.join("\n");
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — AI Genesis Reverser</title>
<style>
:root { color-scheme: light dark; --bg:#f5f7fb; --panel:#ffffff; --text:#1b2230; --muted:#5c677a; --border:#d9e0ea; --accent:#2563eb; --code:#f0f3f8; }
@media (prefers-color-scheme: dark) { :root { --bg:#10141c; --panel:#171d28; --text:#e6ecf5; --muted:#9aa7ba; --border:#2a3445; --accent:#7aa2ff; --code:#0c1017; } }
* { box-sizing: border-box; }
body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
header.top { padding:16px 24px; background:var(--panel); border-bottom:1px solid var(--border); display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
header.top a { color:var(--text); text-decoration:none; font-weight:700; font-size:18px; }
header.top .crumb { color:var(--muted); font-size:14px; }
main { max-width:1200px; margin:0 auto; padding:24px; }
a { color:var(--accent); }
h1,h2,h3 { line-height:1.25; }
.muted { color:var(--muted); }
.grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(240px, 1fr)); gap:16px; }
.card { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:16px; }
.card h2, .card h3 { margin-top:0; }
.badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; border:1px solid var(--border); color:var(--muted); }
.badge.ok { color:#15803d; border-color:#86efac; }
.badge.failed { color:#b91c1c; border-color:#fca5a5; }
.badge.partial { color:#a16207; border-color:#fcd34d; }
table { width:100%; border-collapse:collapse; background:var(--panel); margin:16px 0; }
th, td { border:1px solid var(--border); padding:8px 10px; text-align:left; vertical-align:top; }
th { background:color-mix(in srgb, var(--panel) 80%, var(--border)); }
pre { background:var(--code); border:1px solid var(--border); border-radius:8px; padding:14px; overflow:auto; font-size:13px; line-height:1.45; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
article { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:20px; }
article pre, article table { background:var(--code); }
img.preview { max-width:100%; height:auto; image-rendering:pixelated; background:#000; border:1px solid var(--border); border-radius:8px; }
.thumb { display:block; background:#000; border:1px solid var(--border); border-radius:8px; padding:8px; text-align:center; text-decoration:none; color:var(--text); }
.thumb img { max-width:100%; height:160px; object-fit:contain; image-rendering:pixelated; }
.palette { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:14px; margin-bottom:16px; }
.palette-line { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px; }
.swatch { width:44px; height:44px; border-radius:6px; border:1px solid var(--border); display:flex; align-items:flex-end; justify-content:center; font-size:9px; padding-bottom:2px; color:#fff; text-shadow:0 0 2px #000; }
.button { display:inline-block; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--panel); text-decoration:none; }
ul.files { list-style:none; padding:0; }
ul.files li { padding:6px 0; border-bottom:1px solid var(--border); display:flex; gap:12px; justify-content:space-between; flex-wrap:wrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size:13px; word-break:break-word; }
</style>
</head>
<body>
<header class="top"><a href="/">🎮 AI Genesis Reverser</a><span class="crumb">Просмотр извлечённых ассетов</span></header>
<main>
${body}
</main>
</body>
</html>`;
}

export function renderHomePage(games: GameSummary[]): string {
  const content =
    games.length === 0
      ? `<h1>Извлечённые ассеты</h1><p class="muted">В <code>workspace/extracted/</code> пока нет игр. Запустите <code>full-reverse</code> или команды извлечения, затем обновите страницу.</p>`
      : `<h1>Извлечённые ассеты</h1><p class="muted">Найдено игр: ${games.length}</p><div class="grid">${games
          .map(
            (game) => `<a class="card" style="text-decoration:none;color:inherit" href="${gameUrl(game.name)}">
<h2>${escapeHtml(game.name)}</h2>
<p class="muted">Файлов: ${escapeHtml(game.fileCount)}${game.filesTruncated ? " (список обрезан)" : ""}</p>
${game.hasManifest ? '<span class="badge ok">manifest.json</span> ' : ""}${game.hasReport ? '<span class="badge">report.md</span> ' : ""}${
              game.hasRemakeWeb
                ? '<span class="badge ok">remake web</span>'
                : game.hasRemakePack
                  ? '<span class="badge">remake pack</span>'
                  : ""
            }
</a>`,
          )
          .join("")}</div>`;
  return layout("Извлечённые ассеты", content);
}

function statusBadge(status: string): string {
  const cls = status === "ok" || status === "partial" || status === "failed" ? ` ${status}` : "";
  return `<span class="badge${cls}">${escapeHtml(status)}</span>`;
}

function manifestSection(manifest: StudioManifest, game: string): string {
  const title = manifest.header?.name || manifest.header?.domesticName || manifest.header?.overseasName || game;
  const graphicsLinks: string[] = [];
  if (manifest.graphics?.titleScreenPath) {
    graphicsLinks.push(manifestLink(game, manifest.graphics.titleScreenPath));
  }
  if (manifest.graphics?.palettePath) {
    graphicsLinks.push(manifestLink(game, manifest.graphics.palettePath));
  }
  const trackItems = (Array.isArray(manifest.sound?.tracks) ? manifest.sound.tracks : [])
    .map((track) => {
      const label = manifestLink(game, track.midiPath, track.title || track.key);
      return `<li>${label} <span class="muted">(${escapeHtml(track.noteCount)} нот, ${escapeHtml(track.durationSeconds)}s)</span></li>`;
    })
    .join("");
  const functionItems = (Array.isArray(manifest.logic?.functions) ? manifest.logic.functions : [])
    .map(
      (fn) =>
        `<li>${manifestLink(game, fn.filePath, fn.name)} <span class="muted">${escapeHtml(fn.address)}..${escapeHtml(fn.endAddress)}</span></li>`,
    )
    .join("");
  const driver = manifest.sound?.driver
    ? `<p>Драйвер: <strong>${escapeHtml(manifest.sound.driver.driver)}</strong> (${escapeHtml(manifest.sound.driver.confidence)})</p>`
    : "";

  return `<div class="card">
<h2>${escapeHtml(title)}</h2>
<p class="muted">Игра: <code>${escapeHtml(manifest.game || game)}</code> · Статус пайплайна: ${
    manifest.ok ? statusBadge("ok") : statusBadge("failed")
  }</p>
</div>
<div class="grid" style="margin-top:16px">
<div class="card"><h3>Графика ${statusBadge(manifest.graphics?.status ?? "unknown")}</h3>${
    graphicsLinks.length > 0 ? `<ul>${graphicsLinks.map((link) => `<li>${link}</li>`).join("")}</ul>` : '<p class="muted">Нет данных</p>'
  }${manifest.graphics?.error ? `<p class="muted">${escapeHtml(manifest.graphics.error)}</p>` : ""}</div>
<div class="card"><h3>Звук ${statusBadge(manifest.sound?.status ?? "unknown")}</h3>${driver}${
    trackItems ? `<ul>${trackItems}</ul>` : '<p class="muted">Нет треков</p>'
  }${manifest.sound?.driver?.savedPath ? `<p>${manifestLink(game, manifest.sound.driver.savedPath, "driver.json")}</p>` : ""}${
    manifest.sound?.driverError ? `<p class="muted">${escapeHtml(manifest.sound.driverError)}</p>` : ""
  }${manifest.sound?.musicError ? `<p class="muted">${escapeHtml(manifest.sound.musicError)}</p>` : ""}</div>
<div class="card"><h3>Логика ${statusBadge(manifest.logic?.status ?? "unknown")}</h3>${
    functionItems ? `<ul>${functionItems}</ul>` : '<p class="muted">Нет функций</p>'
  }${manifest.logic?.error ? `<p class="muted">${escapeHtml(manifest.logic.error)}</p>` : ""}</div>
</div>`;
}

export function renderGamePage(params: {
  game: string;
  manifest: StudioManifest | null;
  files: FileEntryInfo[];
  reportMarkdown?: string;
  filesTruncated?: boolean;
  /** Наличие Remake Pack и статической сборки для ссылки/предпросмотра. */
  remake?: { hasPack: boolean; hasWeb: boolean };
}): string {
  const { game, manifest, files, reportMarkdown, filesTruncated, remake } = params;
  const images = files.filter((file) => file.relPath.toLowerCase().endsWith(".png"));
  const fileRows = files
    .map(
      (file) => `<li><a class="mono" href="${viewUrl(game, file.relPath)}">${escapeHtml(file.relPath)}</a><span class="muted">${formatBytes(file.size)} · <a href="${rawUrl(game, file.relPath)}">raw</a></span></li>`,
    )
    .join("");

  const remakeCard =
    remake && (remake.hasPack || remake.hasWeb)
      ? `<div class="card"><h2>Ремейк</h2>${
          remake.hasWeb
            ? `<p>Статическая сборка готова (<code>remake/web/index.html</code>, рантайм без сервера/ROM).</p><p><a class="button" href="${remakeUrl(game)}">▶ Открыть ремейк</a></p>`
            : `<p class="muted">Remake Pack экспортирован, но статическая сборка ещё не создана. Выполните <code>node dist/index.js build-remake ${escapeHtml(game)}</code>.</p>`
        }</div>`
      : "";
  const studioCard = `<div class="card"><h2>Studio UI</h2><p>Дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука, инспектор сущностей, timeline трасс, diff кадров, hot reload предпросмотра, панель конфликтов и регрессий.</p><p><a class="button" href="/studio/${encodeURIComponent(game)}/">🎛 Открыть Studio UI</a></p></div>`;
  const content = `<h1>${escapeHtml(game)}</h1>
${manifest ? manifestSection(manifest, game) : '<p class="muted">manifest.json не найден или повреждён — показан список извлечённых файлов.</p>'}
${studioCard}
${remakeCard}
${
    images.length > 0
      ? `<h2>Изображения</h2><div class="grid">${images
          .map(
            (file) => `<a class="thumb" href="${viewUrl(game, file.relPath)}"><img src="${rawUrl(game, file.relPath)}" alt="${escapeHtml(file.relPath)}" loading="lazy"><span class="mono">${escapeHtml(file.relPath)}</span></a>`,
          )
          .join("")}</div>`
      : ""
  }
<h2>Файлы (${files.length}${filesTruncated ? "+" : ""})</h2>
${filesTruncated ? '<p class="muted">Список файлов обрезан лимитом обхода — показаны не все файлы.</p>' : ""}
${
    files.length > 0
      ? `<ul class="files">${fileRows}</ul>`
      : '<p class="muted">В каталоге игры нет файлов.</p>'
}
${reportMarkdown ? `<h2>Отчёт</h2><article>${renderMarkdownSafe(reportMarkdown)}</article>` : ""}`;
  return layout(game, content);
}

export function renderFilePage(params: {
  game: string;
  relPath: string;
  size: number;
  preview: FilePreview;
}): string {
  const { game, relPath, size, preview } = params;
  const raw = rawUrl(game, relPath);
  const view = viewUrl(game, relPath);
  let body = "";

  switch (preview.kind) {
    case "image":
      body = `<p><img class="preview" src="${raw}" alt="${escapeHtml(relPath)}"></p><p><a class="button" href="${raw}">Открыть оригинал</a></p>`;
      break;
    case "palette": {
      const lines = preview.paletteLines
        .map(
          (line) =>
            `<div class="palette-line">${line
              .map(
                (color) =>
                  `<span class="swatch" style="background:${color}" title="${color}">${color}</span>`,
              )
              .join("")}</div>`,
        )
        .join("");
      body = `<div class="palette">${lines}</div><details><summary>JSON</summary><pre><code>${escapeHtml(preview.prettyJson)}</code></pre></details>`;
      break;
    }
    case "json":
      body = `<pre><code>${escapeHtml(preview.prettyJson)}</code></pre>`;
      break;
    case "markdown":
      body = `<article>${renderMarkdownSafe(preview.markdown)}</article>`;
      break;
    case "text":
      body = `<pre><code>${escapeHtml(preview.text)}</code></pre>`;
      break;
    case "midi":
      body = `<p>MIDI-файл (${formatBytes(size)}). Скачайте и откройте в MIDI-плеере.</p><p><a class="button" href="${raw}" download>Скачать MIDI</a> <a class="button" href="${raw}">Открыть raw</a></p>`;
      break;
    case "binary":
      body = `<p class="muted">${escapeHtml(preview.message)}</p><p><a class="button" href="${raw}" download>Скачать файл</a></p>`;
      break;
  }

  const content = `<p class="muted"><a href="${gameUrl(game)}">← ${escapeHtml(game)}</a></p>
<h1 class="mono">${escapeHtml(relPath)}</h1>
<p class="muted">Размер: ${formatBytes(size)} · <a href="${raw}">raw</a> · <a href="${view}">view</a></p>
${body}`;
  return layout(`${game}/${relPath}`, content);
}
