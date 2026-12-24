#!/usr/bin/env node
// Генерирует docs/cli.md из src/cli-commands.ts (после сборки: dist/cli-commands.js).
// Запуск: npm run docs:cli. Проверка актуальности без записи: npm run docs:check.
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distModule = path.join(repoRoot, "dist", "cli-commands.js");
const outputPath = path.join(repoRoot, "docs", "cli.md");
const checkOnly = process.argv.includes("--check");

if (!fs.existsSync(distModule)) {
  console.error(`Missing ${path.relative(repoRoot, distModule)}. Run "npm run build" first.`);
  process.exit(1);
}

const { renderCliMarkdown } = await import(pathToFileURL(distModule).href);
const markdown = renderCliMarkdown();

if (checkOnly) {
  const existing = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
  // Normalize CRLF so the check is independent of Windows checkout settings.
  const existingNormalized = existing.replace(/\r\n/g, "\n");
  if (existingNormalized !== markdown) {
    console.error(
      `${path.relative(repoRoot, outputPath)} is out of date. Run "npm run docs:cli" and commit the result.`,
    );
    process.exit(1);
  }
  console.log(`${path.relative(repoRoot, outputPath)} is up to date.`);
} else {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, markdown, "utf8");
  console.log(`Generated ${path.relative(repoRoot, outputPath)} (${Buffer.byteLength(markdown, "utf8")} bytes).`);
}
