import { execFileSync } from "child_process";
import * as path from "path";

// Один общий tsc-билд dist перед всеми тестами: CLI smoke-файлы больше не
// соревнуются за запись в dist/ в параллельных воркерах (флейк cli-inspect).
export default function setup(): void {
  const repoRoot = process.cwd();
  const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tscBin, "-p", "tsconfig.json"], { cwd: repoRoot, stdio: "pipe" });
}
