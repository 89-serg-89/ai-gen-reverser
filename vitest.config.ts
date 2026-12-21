import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Один общий tsc-билд dist перед всеми тестами (см. tests/global-setup.ts).
    globalSetup: ["./tests/global-setup.ts"],
    hookTimeout: 30000,
    testTimeout: 30000,
  },
});
