import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // CLI-тесты параллельно запускают tsc в beforeAll; на медленных машинах 10s мало.
    hookTimeout: 30000,
    testTimeout: 30000,
  },
});
