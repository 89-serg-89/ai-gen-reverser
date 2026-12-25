// Этап 12.4: звуковая подсистема HLE перенесена в браузерный Runtime (`core/genesis-sound.ts`).
// Extractor реэкспортирует модуль для эмулятора/HLE/трасс (граница extractor → runtime).
export * from "@ai-gen-reverser/runtime/core/genesis-sound.js";
