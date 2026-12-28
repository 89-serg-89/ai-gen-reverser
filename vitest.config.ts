import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Один общий tsc-билд dist перед всеми тестами (см. tests/global-setup.ts).
    globalSetup: ["./tests/global-setup.ts"],
    // Этап 15.0a: браузерный E2E — отдельный гейт `npm run test:e2e`, не часть быстрого `npm test`.
    exclude: [...configDefaults.exclude, "tests/browser-e2e.test.ts", "tests/mcp-verify.test.ts"],
    hookTimeout: 30000,
    testTimeout: 30000,
  },
});
