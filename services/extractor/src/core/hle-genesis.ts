// Этап 12.4: HLE-система Genesis перенесена в браузерный Runtime (`core/hle-genesis.ts`).
// Extractor реэкспортирует модуль для эмулятора/исполнителя ядра (граница extractor → runtime).
export * from "@ai-gen-reverser/runtime/core/hle-genesis.js";
