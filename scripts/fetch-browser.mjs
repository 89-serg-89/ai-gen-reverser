#!/usr/bin/env node
// Этап 15.0a: dev-only установка Chromium для Playwright в gitignored workspace/browsers/
// (по образцу workspace/oracle/). Браузеры не входят в продукт, Docker-образ и сборки.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "node_modules", "playwright-core", "cli.js");
if (!fs.existsSync(cliPath)) {
  console.error("playwright-core не установлен. Выполните 'npm install'.");
  process.exit(1);
}

const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
  ? path.resolve(process.env.PLAYWRIGHT_BROWSERS_PATH)
  : path.join(repoRoot, "workspace", "browsers");
fs.mkdirSync(browsersPath, { recursive: true });

console.log(`Установка Chromium для Playwright в ${browsersPath} ...`);
const result = spawnSync(process.execPath, [cliPath, "install", "chromium"], {
  cwd: repoRoot,
  stdio: "inherit",
  env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersPath },
});
if (result.status !== 0) {
  console.error("Установка Chromium не удалась.");
  process.exit(result.status ?? 1);
}

fs.writeFileSync(
  path.join(browsersPath, "PLAYWRIGHT-NOTICE.txt"),
  [
    "Dev-only Playwright Chromium browser cache — NOT part of the product, Remake Pack or web build.",
    `Package: playwright-core@${JSON.parse(fs.readFileSync(path.join(repoRoot, "node_modules", "playwright-core", "package.json"), "utf8")).version}`,
    "License: Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0)",
    "Directory: workspace/browsers/ (gitignored)",
    `Command: node scripts/fetch-browser.mjs (PLAYWRIGHT_BROWSERS_PATH=${browsersPath})`,
    "",
  ].join("\n"),
  "utf8",
);
console.log("Chromium установлен (dev-only, workspace/browsers/ в .gitignore).");
console.log("Запуск E2E: npm run test:e2e");
