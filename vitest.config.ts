import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Один общий tsc-билд dist перед всеми тестами (см. tests/global-setup.ts).
    globalSetup: ["./tests/global-setup.ts"],
    // Этап 15.0a: браузерный E2E — отдельный гейт `npm run test:e2e`, не часть быстрого `npm test`.
    exclude: [...configDefaults.exclude, "tests/browser-e2e.test.ts", "tests/mcp-verify.test.ts"],
    hookTimeout: 30000,
    // Spawn-heavy CLI-тесты (несколько последовательных запусков dist/index.js) под
    // параллельной нагрузкой не укладываются в 30 с (TD-64); 60 с — без ослабления проверок.
    testTimeout: 60000,
  },
});
