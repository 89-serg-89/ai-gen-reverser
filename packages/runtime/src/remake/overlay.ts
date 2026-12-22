// Этап 7.6: читаемый HUD/оверлей поверх сцены: Canvas 2D (без Node/DOM-зависимостей).
// Текст рисуется встроенным пиксельным шрифтом 5x7 (fillRect), а не fillText: шрифт не
// зависит от системных шрифтов браузера и остаётся чётким при целочисленном
// масштабировании канваса 320x224.

import {
  PIXEL_FONT_ADVANCE,
  PIXEL_FONT_GLYPH_HEIGHT,
  PIXEL_FONT_LINE_HEIGHT,
  drawPixelText,
  measurePixelText,
  wrapPixelText,
} from "./pixel-font.js";

export interface OverlayContext {
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
}

export interface OverlayOptions {
  viewport: { width: number; height: number };
  lines: readonly string[];
  prompt?: string;
  align?: "top" | "bottom";
}

/** Рисует полупрозрачную панель HUD/подсказки пиксельным шрифтом (чётко при любом масштабе). */
export function drawHudOverlay(ctx: OverlayContext, options: OverlayOptions): boolean {
  const { viewport } = options;
  const prompt = options.prompt ?? "";
  const rawLines = [...options.lines.filter((line) => line.length > 0)];
  if (prompt.length > 0) rawLines.push(prompt);
  if (rawLines.length === 0) return false;
  if (typeof ctx.fillRect !== "function") return false;

  const padding = 4;
  const maxTextWidth = Math.max(PIXEL_FONT_ADVANCE, viewport.width - padding * 2);
  const wrapped: { text: string; isPrompt: boolean }[] = [];
  for (let index = 0; index < rawLines.length; index++) {
    const line = rawLines[index];
    const isPrompt = prompt.length > 0 && index === rawLines.length - 1;
    for (const chunk of wrapPixelText(line, maxTextWidth)) {
      wrapped.push({ text: chunk, isPrompt });
    }
  }
  if (wrapped.length === 0) return false;

  const lineHeight = PIXEL_FONT_LINE_HEIGHT;
  const panelHeight = wrapped.length * lineHeight + padding * 2 - 2;
  const panelY =
    options.align === "top" ? 0 : Math.max(0, viewport.height - panelHeight);

  ctx.fillStyle = "rgba(0, 0, 0, 0.62)";
  ctx.fillRect(0, panelY, viewport.width, panelHeight);

  for (let index = 0; index < wrapped.length; index++) {
    const line = wrapped[index];
    const lineY = panelY + padding + index * lineHeight;
    ctx.fillStyle = line.isPrompt ? "#9fe8ff" : "#f4f7fb";
    // Пиксельная тень/подложка не нужна: панель уже тёмная, глифы 1px.
    drawPixelText(ctx, line.text, padding, lineY);
  }
  return true;
}

/** Ширина строки HUD в пикселях (для тестов/расчёта переноса). */
export function hudTextWidth(text: string): number {
  return measurePixelText(text);
}

export const HUD_GLYPH_HEIGHT = PIXEL_FONT_GLYPH_HEIGHT;
