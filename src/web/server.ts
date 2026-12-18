import * as http from "http";
import * as fs from "fs/promises";
import * as path from "path";
import { getWorkspaceRoot, isInside } from "../tools/path-guard.js";
import type { FullReverseManifest } from "../core/full-report.js";
import {
  escapeHtml,
  formatBytes,
  renderFilePage,
  renderGamePage,
  renderHomePage,
  type FileEntryInfo,
  type FilePreview,
  type GameSummary,
} from "./pages.js";

export interface WebServerOptions {
  /** Корень workspace (по умолчанию getWorkspaceRoot()). */
  workspaceRoot?: string;
  /** Корень извлечённых ассетов (по умолчанию <workspace>/extracted). */
  extractedRoot?: string;
  /** Адрес прослушивания (по умолчанию 127.0.0.1 — только локально). */
  host?: string;
  /** Порт (0 — выбрать свободный; по умолчанию 3000). */
  port?: number;
}

export interface WebServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  extractedRoot: string;
  close: () => Promise<void>;
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_BYTES = 4 * 1024 * 1024;

const RAW_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".mid": "audio/midi",
  ".midi": "audio/midi",
  ".md": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".txt",
  ".log",
  ".csv",
  ".xml",
  ".yml",
  ".yaml",
  ".ini",
  ".cfg",
  ".asm",
  ".s",
  ".c",
  ".h",
  ".js",
  ".mjs",
]);

const HTML_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'";

type SafeResolution =
  | { ok: true; realPath: string; kind: "file" | "directory"; size: number }
  | { ok: false; status: number; message: string };

/** Декодирует pathname по сегментам; отклоняет traversal, пустые сегменты и NUL. */
function decodeSegments(pathname: string): string[] | null {
  const rawParts = pathname.split("/").slice(1);
  if (rawParts.length > 0 && rawParts[rawParts.length - 1] === "") rawParts.pop();
  const segments: string[] = [];
  for (const raw of rawParts) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      return null;
    }
    segments.push(segment);
  }
  return segments;
}

async function resolveSafe(
  root: string,
  segments: string[],
  expected: "file" | "directory" | "any",
): Promise<SafeResolution> {
  const candidate = path.resolve(root, ...segments);
  if (candidate === root || !isInside(root, candidate)) {
    return { ok: false, status: 403, message: "Forbidden path" };
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, status: 404, message: "Extracted directory not found" };
    }
    throw error;
  }

  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, message: "Not found" };
    }
    throw error;
  }
  if (realCandidate === realRoot || !isInside(realRoot, realCandidate)) {
    return { ok: false, status: 403, message: "Forbidden path" };
  }

  const stat = await fs.stat(realCandidate);
  if (stat.isFile() && (expected === "file" || expected === "any")) {
    return { ok: true, realPath: realCandidate, kind: "file", size: stat.size };
  }
  if (stat.isDirectory() && (expected === "directory" || expected === "any")) {
    return { ok: true, realPath: realCandidate, kind: "directory", size: 0 };
  }
  return { ok: false, status: 404, message: "Not found" };
}

async function walkFiles(rootDir: string, baseDir: string = rootDir, acc: FileEntryInfo[] = []): Promise<FileEntryInfo[]> {
  if (acc.length > 20000) return acc;
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return acc;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, baseDir, acc);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(full);
        const relPath = path.relative(baseDir, full).split(path.sep).join("/");
        acc.push({ relPath, size: stat.size });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return acc;
}

async function listGames(extractedRoot: string): Promise<GameSummary[]> {
  let entries;
  try {
    entries = await fs.readdir(extractedRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const games: GameSummary[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    const dir = path.join(extractedRoot, entry.name);
    const files = await walkFiles(dir);
    const names = new Set(files.map((file) => file.relPath));
    games.push({
      name: entry.name,
      fileCount: files.length,
      hasManifest: names.has("manifest.json"),
      hasReport: names.has("report.md"),
    });
  }
  games.sort((a, b) => a.name.localeCompare(b.name));
  return games;
}

async function readOptionalText(
  extractedRoot: string,
  segments: string[],
  maxBytes: number,
): Promise<string | null> {
  const resolved = await resolveSafe(extractedRoot, segments, "file");
  if (!resolved.ok) return null;
  if (resolved.size > maxBytes) return null;
  try {
    return await fs.readFile(resolved.realPath, "utf8");
  } catch {
    return null;
  }
}

function parseManifest(text: string | null): FullReverseManifest | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as Partial<FullReverseManifest>;
    if (candidate.schemaVersion !== 1 || typeof candidate.game !== "string") return null;
    return candidate as FullReverseManifest;
  } catch {
    return null;
  }
}

function extractPaletteLines(data: unknown): string[][] | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const palettes = (data as { palettes?: unknown }).palettes;
  if (!Array.isArray(palettes)) return null;
  const lines: string[][] = [];
  for (const palette of palettes) {
    if (!palette || typeof palette !== "object") continue;
    const colors = (palette as { colors?: unknown }).colors;
    if (!Array.isArray(colors)) continue;
    const line: string[] = [];
    for (const color of colors) {
      if (!color || typeof color !== "object") continue;
      const hex = (color as { hex?: unknown }).hex;
      if (typeof hex === "string" && /^#[0-9a-fA-F]{6}$/.test(hex)) line.push(hex);
    }
    if (line.length > 0) lines.push(line);
  }
  return lines.length > 0 ? lines : null;
}

async function buildPreview(relPath: string, realPath: string, size: number): Promise<FilePreview> {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".png") return { kind: "image" };
  if (ext === ".mid" || ext === ".midi") return { kind: "midi" };

  if (ext === ".json" || ext === ".md" || TEXT_EXTENSIONS.has(ext)) {
    if (size > MAX_TEXT_BYTES) {
      return {
        kind: "binary",
        message: `Файл слишком большой для предпросмотра (${formatBytes(size)} > ${formatBytes(MAX_TEXT_BYTES)}).`,
      };
    }
    const text = await fs.readFile(realPath, "utf8");
    if (ext === ".json") {
      try {
        const parsed: unknown = JSON.parse(text);
        const prettyJson = JSON.stringify(parsed, null, 2) ?? text;
        const paletteLines = extractPaletteLines(parsed);
        if (paletteLines) return { kind: "palette", paletteLines, prettyJson };
        return { kind: "json", prettyJson };
      } catch {
        return { kind: "text", text };
      }
    }
    if (ext === ".md") return { kind: "markdown", markdown: text };
    return { kind: "text", text };
  }

  return { kind: "binary", message: `Бинарный или неизвестный файл (${formatBytes(size)}).` };
}

function sendResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer | string,
): void {
  const buffer = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(status, {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Length": String(buffer.length),
    ...headers,
  });
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(buffer);
  }
}

function sendHtml(req: http.IncomingMessage, res: http.ServerResponse, status: number, html: string): void {
  sendResponse(req, res, status, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": HTML_CSP }, html);
}

function sendErrorPage(req: http.IncomingMessage, res: http.ServerResponse, status: number, message: string): void {
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${status}</title></head><body><h1>${status}</h1><p>${escapeHtml(message)}</p><p><a href="/">На главную</a></p></body></html>`;
  sendHtml(req, res, status, html);
}

async function handleHome(req: http.IncomingMessage, res: http.ServerResponse, extractedRoot: string): Promise<void> {
  const games = await listGames(extractedRoot);
  sendHtml(req, res, 200, renderHomePage(games));
}

async function handleGame(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
): Promise<void> {
  const resolved = await resolveSafe(extractedRoot, [game], "directory");
  if (!resolved.ok) {
    sendErrorPage(req, res, resolved.status, resolved.message);
    return;
  }
  const [manifestText, reportMarkdown] = await Promise.all([
    readOptionalText(extractedRoot, [game, "manifest.json"], MAX_MANIFEST_BYTES),
    readOptionalText(extractedRoot, [game, "report.md"], MAX_REPORT_BYTES),
  ]);
  const manifest = parseManifest(manifestText);
  const files = await walkFiles(resolved.realPath);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const html = renderGamePage({
    game,
    manifest,
    files,
    ...(reportMarkdown ? { reportMarkdown } : {}),
  });
  sendHtml(req, res, 200, html);
}

async function handleView(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  relSegments: string[],
): Promise<void> {
  const resolved = await resolveSafe(extractedRoot, [game, ...relSegments], "file");
  if (!resolved.ok) {
    sendErrorPage(req, res, resolved.status, resolved.message);
    return;
  }
  const relPath = relSegments.join("/");
  const preview = await buildPreview(relPath, resolved.realPath, resolved.size);
  sendHtml(req, res, 200, renderFilePage({ game, relPath, size: resolved.size, preview }));
}

function safeDownloadName(relPath: string): string {
  return path.basename(relPath).replace(/[^a-zA-Z0-9._-]/g, "_") || "file.bin";
}

async function handleRaw(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  relSegments: string[],
): Promise<void> {
  const resolved = await resolveSafe(extractedRoot, [game, ...relSegments], "file");
  if (!resolved.ok) {
    sendErrorPage(req, res, resolved.status, resolved.message);
    return;
  }
  const relPath = relSegments.join("/");
  const ext = path.extname(relPath).toLowerCase();
  const contentType = RAW_CONTENT_TYPES[ext] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  };
  if (!RAW_CONTENT_TYPES[ext]) {
    headers["Content-Disposition"] = `attachment; filename="${safeDownloadName(relPath)}"`;
  }
  const body = await fs.readFile(resolved.realPath);
  sendResponse(req, res, 200, headers, body);
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
): Promise<void> {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    sendResponse(req, res, 405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" }, "Method Not Allowed");
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    sendErrorPage(req, res, 400, "Malformed URL");
    return;
  }
  const segments = decodeSegments(url.pathname);
  if (!segments) {
    sendErrorPage(req, res, 400, "Malformed path");
    return;
  }

  if (segments.length === 0) {
    await handleHome(req, res, extractedRoot);
    return;
  }

  const [route, game, ...rest] = segments;
  if (route === "game" && game && rest.length === 0) {
    await handleGame(req, res, extractedRoot, game);
    return;
  }
  if (route === "view" && game && rest.length > 0) {
    await handleView(req, res, extractedRoot, game, rest);
    return;
  }
  if (route === "raw" && game && rest.length > 0) {
    await handleRaw(req, res, extractedRoot, game, rest);
    return;
  }
  sendErrorPage(req, res, 404, "Not found");
}

export async function startWebServer(options: WebServerOptions = {}): Promise<WebServerHandle> {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? getWorkspaceRoot());
  const extractedRoot = path.resolve(options.extractedRoot ?? path.join(workspaceRoot, "extracted"));
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new Error("Invalid host");
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res, extractedRoot).catch((error) => {
      if (!res.headersSent) {
        sendErrorPage(req, res, 500, error instanceof Error ? error.message : String(error));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "localhost" : host;
  return {
    server,
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    extractedRoot,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

// Реэкспорт URL-хелперов для удобства тестов и возможных внешних интеграций.
export { gameUrl, rawUrl, viewUrl } from "./pages.js";
