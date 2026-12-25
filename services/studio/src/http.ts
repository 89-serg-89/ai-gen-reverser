// Общие HTTP-хелперы Studio (сервер просмотра и Studio UI).

import type * as http from "http";
import { escapeHtml } from "./pages.js";

export function sendBuffer(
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
  if (req.method === "HEAD") res.end();
  else res.end(buffer);
}

export function sendHtmlWithCsp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  html: string,
  csp: string,
): void {
  sendBuffer(
    req,
    res,
    status,
    { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp },
    html,
  );
}

export function sendErrorHtml(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  message: string,
  csp?: string,
): void {
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${status}</title></head><body><h1>${status}</h1><p>${escapeHtml(message)}</p><p><a href="/">На главную</a></p></body></html>`;
  sendBuffer(
    req,
    res,
    status,
    {
      "Content-Type": "text/html; charset=utf-8",
      ...(csp ? { "Content-Security-Policy": csp } : {}),
    },
    html,
  );
}

export function sendJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  value: unknown,
): void {
  sendBuffer(
    req,
    res,
    status,
    { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    `${JSON.stringify(value)}\n`,
  );
}

export class RequestBodyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RequestBodyError";
    this.status = status;
  }
}

/** Читает JSON-тело запроса с ограничением размера; отклоняет не-JSON Content-Type. */
export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 1024 * 1024,
): Promise<unknown> {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new RequestBodyError(415, "Expected application/json request body");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new RequestBodyError(413, `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) throw new RequestBodyError(400, "Empty JSON body");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RequestBodyError(
      400,
      `Malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
