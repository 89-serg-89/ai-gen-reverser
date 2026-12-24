import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("CLI documentation", () => {
  it("docs/cli.md is generated from src/cli-commands.ts and up to date", () => {
    const output = execFileSync(process.execPath, [path.join(repoRoot, "scripts", "gen-cli-doc.mjs"), "--check"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(output).toContain("up to date");
  });

  it("every CLI command from src/cli-commands.ts has usage, summary and docs details", async () => {
    const mod = await import("../src/cli-commands.js");
    const names = new Set<string>();
    for (const cmd of mod.CLI_COMMANDS) {
      expect(cmd.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(names.has(cmd.name)).toBe(false);
      names.add(cmd.name);
      expect(cmd.usage.startsWith(cmd.name)).toBe(true);
      expect(cmd.summary.length).toBeGreaterThan(5);
      expect(cmd.details.length).toBeGreaterThan(0);
    }
    expect(names.size).toBeGreaterThanOrEqual(30);
  });
});
