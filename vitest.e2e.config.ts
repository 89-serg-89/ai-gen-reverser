import { defineConfig } from "vitest/config";

// Этап 15.0a: отдельный гейт E2E в настоящем браузере (`npm run test:e2e`).
// Без установленного Chromium тесты пропускаются (`describe.skipIf`), гейт зелёный.
export default defineConfig({
  test: {
    globalSetup: ["./tests/global-setup.ts"],
    include: ["tests/browser-e2e.test.ts", "tests/mcp-verify.test.ts"],
    hookTimeout: 240000,
    testTimeout: 120000,
  },
});
