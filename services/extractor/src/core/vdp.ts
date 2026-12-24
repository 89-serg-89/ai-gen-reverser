// Этап 9.3 + 12.1: VDP-модель и рендерер перенесены в браузерный Runtime
// (`packages/runtime/src/core/vdp.ts`); Extractor реэкспортирует их для эмулятора,
// HLE и CLI. Модуль браузерно-безопасен (без Node-builtins).
export * from "@ai-gen-reverser/runtime/core/vdp.js";
