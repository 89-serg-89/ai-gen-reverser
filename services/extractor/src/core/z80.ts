// Этап 12.4: Z80-интерпретатор перенесён в браузерный Runtime (`core/z80.ts`).
// Extractor реэкспортирует модуль для эмулятора/тестов (граница extractor → runtime).
export * from "@ai-gen-reverser/runtime/core/z80.js";
