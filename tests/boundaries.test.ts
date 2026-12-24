// Этап 8.1: жёсткие границы монорепозитория (contracts/runtime/sdk + services/*).
// Тест статически проверяет импорты в исходниках: кто кого может импортировать,
// браузерные пакеты не тянут Node-builtins, относительные импорты не выходят за пакет.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

type WorkspaceName = "contracts" | "runtime" | "sdk" | "extractor" | "studio" | "builder";

const PACKAGE_DIRS: Record<WorkspaceName, string> = {
  contracts: "packages/contracts",
  runtime: "packages/runtime",
  sdk: "packages/sdk",
  extractor: "services/extractor",
  studio: "services/studio",
  builder: "services/builder",
};

const PACKAGE_NAMES: Record<WorkspaceName, string> = {
  contracts: "@ai-gen-reverser/contracts",
  runtime: "@ai-gen-reverser/runtime",
  sdk: "@ai-gen-reverser/sdk",
  extractor: "@ai-gen-reverser/extractor",
  studio: "@ai-gen-reverser/studio",
  builder: "@ai-gen-reverser/builder",
};

/** Разрешённые внутренние зависимости пакетов/сервисов (направленный граф). */
const ALLOWED_INTERNAL: Record<WorkspaceName, WorkspaceName[]> = {
  contracts: [],
  runtime: ["contracts"],
  sdk: ["contracts", "runtime"],
  extractor: ["contracts", "runtime"],
  studio: ["contracts", "runtime", "sdk"],
  builder: ["contracts", "runtime", "sdk", "studio"],
};

/** Браузерно-безопасные пакеты: никаких Node-builtins в исходниках. */
const BROWSER_SAFE: WorkspaceName[] = ["runtime", "sdk"];

const NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "fs/promises",
  "http",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
]);

const repoRoot = process.cwd();

function walkTypeScriptFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTypeScriptFiles(abs));
    else if (/\.(ts|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(abs);
  }
  return out;
}

function extractImportSpecifiers(content: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /(?:^|[^\w$])(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      specs.add(match[1]);
    }
  }
  return [...specs];
}

interface BoundaryViolation {
  package: WorkspaceName;
  file: string;
  specifier: string;
  reason: string;
}

function checkBoundaries(): { violations: BoundaryViolation[]; scannedFiles: number } {
  const violations: BoundaryViolation[] = [];
  let scannedFiles = 0;

  for (const [pkg, dir] of Object.entries(PACKAGE_DIRS) as Array<[WorkspaceName, string]>) {
    const srcDir = path.join(repoRoot, dir, "src");
    for (const abs of walkTypeScriptFiles(srcDir)) {
      scannedFiles++;
      const relFile = path.relative(repoRoot, abs).split(path.sep).join("/");
      const content = fs.readFileSync(abs, "utf8");
      for (const spec of extractImportSpecifiers(content)) {
        if (spec.startsWith(".")) {
          const resolved = path.resolve(path.dirname(abs), spec);
          const relToSrc = path.relative(srcDir, resolved);
          if (relToSrc.startsWith("..") || path.isAbsolute(relToSrc)) {
            violations.push({ package: pkg, file: relFile, specifier: spec, reason: "относительный импорт выходит за src пакета" });
          }
          continue;
        }
        if (spec.startsWith("@ai-gen-reverser/")) {
          const targetPkg = spec.slice("@ai-gen-reverser/".length).split("/")[0] as WorkspaceName;
          if (!(targetPkg in PACKAGE_DIRS)) {
            violations.push({ package: pkg, file: relFile, specifier: spec, reason: "неизвестный workspace-пакет" });
            continue;
          }
          if (!ALLOWED_INTERNAL[pkg].includes(targetPkg)) {
            violations.push({
              package: pkg,
              file: relFile,
              specifier: spec,
              reason: `пакет ${pkg} не может импортировать ${targetPkg} (разрешено: ${ALLOWED_INTERNAL[pkg].join(", ") || "никого"})`,
            });
          }
          if (
            (pkg === "runtime" || pkg === "sdk") &&
            spec.startsWith(`${PACKAGE_NAMES.contracts}/node/`)
          ) {
            violations.push({
              package: pkg,
              file: relFile,
              specifier: spec,
              reason: "браузерный пакет не может импортировать contracts/node/* (Node-builtins)",
            });
          }
          continue;
        }
        const bare = spec.startsWith("node:") ? spec.slice("node:".length) : spec;
        const rootBare = bare.split("/")[0];
        if (NODE_BUILTINS.has(bare) || NODE_BUILTINS.has(rootBare)) {
          const contractsNodeHelper =
            pkg === "contracts" && relFile.startsWith(`${PACKAGE_DIRS.contracts}/src/node/`);
          if (!contractsNodeHelper && (BROWSER_SAFE.includes(pkg) || pkg === "contracts")) {
            violations.push({
              package: pkg,
              file: relFile,
              specifier: spec,
              reason: `${pkg} должен быть браузерно-безопасным (Node-builtin запрещён${pkg === "contracts" ? ", кроме contracts/src/node/**" : ""})`,
            });
          }
        }
      }
    }
  }
  return { violations, scannedFiles };
}

function packageNameToWorkspaceName(name: string): WorkspaceName | null {
  for (const [pkg, expected] of Object.entries(PACKAGE_NAMES) as Array<[WorkspaceName, string]>) {
    if (expected === name) return pkg;
  }
  return null;
}

describe("Этап 8.1: границы монорепозитория", () => {
  it("корневой package.json объявляет workspace-пакеты packages/* и services/*", () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      workspaces?: string[];
      scripts?: Record<string, string>;
    };
    expect(rootPkg.workspaces).toEqual(["packages/*", "services/*"]);
    expect(rootPkg.scripts?.build).toContain("tsc -b");
  });

  it("все шесть пакетов/сервисов существуют и имеют корректные манифесты", () => {
    for (const pkg of Object.keys(PACKAGE_DIRS) as WorkspaceName[]) {
      const dir = path.join(repoRoot, PACKAGE_DIRS[pkg]);
      const manifestPath = path.join(dir, "package.json");
      expect(fs.existsSync(manifestPath), `нет ${manifestPath}`).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        name: string;
        type: string;
        exports?: Record<string, unknown>;
        dependencies?: Record<string, string>;
      };
      expect(manifest.name).toBe(PACKAGE_NAMES[pkg]);
      expect(manifest.type).toBe("module");
      expect(manifest.exports?.["./*.js"]).toBeDefined();
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        if (!dep.startsWith("@ai-gen-reverser/")) continue;
        const depName = packageNameToWorkspaceName(dep);
        expect(depName, `неизвестная зависимость ${dep} в ${pkg}`).not.toBeNull();
        expect(ALLOWED_INTERNAL[pkg], `${pkg} не должен зависеть от ${dep}`).toContain(depName);
      }
      expect(fs.existsSync(path.join(dir, "tsconfig.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "src/index.ts"))).toBe(true);
    }
  });

  it("импорты в исходниках соблюдают направленный граф зависимостей", () => {
    const { violations, scannedFiles } = checkBoundaries();
    expect(scannedFiles).toBeGreaterThan(60);
    expect(
      violations.map((v) => `${v.file}: ${v.specifier} — ${v.reason}`),
    ).toEqual([]);
  });

  it("runtime не знает про Extractor/Studio/Builder, а Studio — про Extractor", () => {
    const runtime = ALLOWED_INTERNAL.runtime;
    const studio = ALLOWED_INTERNAL.studio;
    expect(runtime).not.toContain("extractor");
    expect(runtime).not.toContain("studio");
    expect(runtime).not.toContain("builder");
    expect(studio).not.toContain("extractor");

    // Проверяем, что в runtime/studio действительно нет утечек ROM-инструментов по импортам.
    const runtimeFiles = walkTypeScriptFiles(path.join(repoRoot, PACKAGE_DIRS.runtime, "src"));
    const studioFiles = walkTypeScriptFiles(path.join(repoRoot, PACKAGE_DIRS.studio, "src"));
    for (const file of [...runtimeFiles, ...studioFiles]) {
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      expect(specs.some((s) => s.startsWith(`${PACKAGE_NAMES.extractor}/`) || s === PACKAGE_NAMES.extractor)).toBe(false);
    }
  });

  it("8.4: ROM/r2/эмулятор живут в Extractor, игра и правки — в Studio, Runtime — только движок", () => {
    const extractorSrc = path.join(repoRoot, PACKAGE_DIRS.extractor, "src");
    const studioSrc = path.join(repoRoot, PACKAGE_DIRS.studio, "src");
    const runtimeSrc = path.join(repoRoot, PACKAGE_DIRS.runtime, "src");

    // Эмулятор и исполнитель M68k-окон принадлежат Extractor.
    for (const rel of ["core/m68k-emulator.ts", "core/remake-logic.ts", "core/logic-bridge.ts"]) {
      expect(fs.existsSync(path.join(extractorSrc, rel)), `Extractor должен содержать ${rel}`).toBe(true);
    }
    // Игровые адаптеры, регрессии и проектные правки принадлежат Studio.
    for (const rel of ["games/index.ts", "games/generic.ts", "games/dune/index.ts", "games/dune/demo.ts", "validation.ts", "project-session.ts"]) {
      expect(fs.existsSync(path.join(studioSrc, rel)), `Studio должен содержать ${rel}`).toBe(true);
    }

    // В Runtime не осталось ни эмулятора, ни игровых адаптеров, ни валидации/правок.
    for (const rel of [
      "core/m68k-emulator.ts",
      "core/remake-logic.ts",
      "core/remake-validation.ts",
      "remake/logic-bridge.ts",
      "games/index.ts",
      "games/generic.ts",
      "games/dune/index.ts",
    ]) {
      expect(fs.existsSync(path.join(runtimeSrc, rel)), `Runtime не должен содержать ${rel}`).toBe(false);
    }
    for (const file of walkTypeScriptFiles(runtimeSrc)) {
      const rel = path.relative(runtimeSrc, file).split(path.sep).join("/");
      expect(rel.startsWith("games/"), `Runtime не должен содержать игровые адаптеры: ${rel}`).toBe(false);
      const content = fs.readFileSync(file, "utf8");
      const specs = extractImportSpecifiers(content);
      expect(
        specs.some((s) => /(?:^|\/)(?:remake-logic|logic-bridge|remake-validation|m68k-emulator)(?:\.js)?$/.test(s)),
        `${rel} импортирует эмулятор/валидацию`,
      ).toBe(false);
    }

    // Игровые адаптеры внедряются в Runtime на этапе сборки, а не импортируются из пакета.
    const runtimeMain = fs.readFileSync(path.join(runtimeSrc, "remake", "main.ts"), "utf8");
    expect(runtimeMain).toContain('from "virtual:remake-game"');
    expect(runtimeMain).not.toMatch(/from\s+["'][^"']*games\//);

    // В типах и коде Studio нет ROM-полей (romPath/romFile): только производные данные.
    for (const file of walkTypeScriptFiles(studioSrc)) {
      const content = fs.readFileSync(file, "utf8");
      expect(content, `${path.relative(repoRoot, file)} содержит ROM-поле`).not.toMatch(
        /\b(?:romPath|romFile)\??\s*:/,
      );
    }
    // Studio, как и Runtime, не импортирует r2/эмулятор Extractor (кроме разрешённого графа).
    for (const file of walkTypeScriptFiles(studioSrc)) {
      const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
      expect(specs.some((s) => s.startsWith(`${PACKAGE_NAMES.extractor}/`) || s === PACKAGE_NAMES.extractor)).toBe(false);
    }

    // Сборщик имеет право зависеть от Studio (адаптеры игры внедряются в бандл) и SDK (компиляция хуков).
    const builderManifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, PACKAGE_DIRS.builder, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    expect(builderManifest.dependencies?.[PACKAGE_NAMES.studio]).toBeDefined();
    expect(builderManifest.dependencies?.[PACKAGE_NAMES.sdk]).toBeDefined();
  });

  it("9.1: headless-оракул — dev-инструмент Extractor, не проникает в браузерные пакеты/Studio/Builder", () => {
    const extractorSrc = path.join(repoRoot, PACKAGE_DIRS.extractor, "src");
    for (const rel of [
      "oracle/index.ts",
      "oracle/oracle-spec.ts",
      "oracle/oracle-input.ts",
      "oracle/headless-oracle.ts",
      "oracle/differential-bench.ts",
      "oracle/differential-equivalence.ts",
      "oracle/corpus.ts",
    ]) {
      expect(fs.existsSync(path.join(extractorSrc, rel)), `Extractor должен содержать ${rel}`).toBe(true);
    }
    const extractorManifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, PACKAGE_DIRS.extractor, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    // Внешний dev-эталон с некоммерческой лицензией не входит в зависимости/лок/образ продукта.
    expect(extractorManifest.dependencies?.["romdev-core-gpgx"]).toBeUndefined();
    expect(extractorManifest.optionalDependencies?.["romdev-core-gpgx"]).toBeUndefined();
    const lockContent = fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8");
    expect(lockContent).not.toContain("romdev-core-gpgx");
    const gitignore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8");
    for (const ignored of ["workspace/oracle/", "workspace/reference/", "workspace/traces/"]) {
      expect(gitignore).toContain(ignored);
    }

    // Пакет оракула (некоммерческая лицензия) и его импорт допустимы только в Extractor.
    for (const pkg of ["contracts", "runtime", "sdk", "studio", "builder"] as WorkspaceName[]) {
      const pkgDir = path.join(repoRoot, PACKAGE_DIRS[pkg]);
      const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      expect(manifest.dependencies?.["romdev-core-gpgx"], `${pkg} не должен зависеть от оракула`).toBeUndefined();
      expect(manifest.optionalDependencies?.["romdev-core-gpgx"], `${pkg} не должен зависеть от оракула`).toBeUndefined();
      for (const file of walkTypeScriptFiles(path.join(pkgDir, "src"))) {
        const content = fs.readFileSync(file, "utf8");
        const rel = path.relative(repoRoot, file).split(path.sep).join("/");
        expect(content, `${rel} упоминает пакет оракула`).not.toContain("romdev-core-gpgx");
        const specs = extractImportSpecifiers(content);
        expect(
          specs.some((s) => /(?:^|\/)oracle\//.test(s) || s.includes("romdev-core-gpgx")),
          `${rel} импортирует оракул`,
        ).toBe(false);
      }
    }
  });

  it("12.1: VDP-железо/рендерер в Runtime, контракт vdp-state в contracts, golden — только в oracle", () => {
    const runtimeVdp = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "core", "vdp.ts");
    const extractorVdp = path.join(repoRoot, PACKAGE_DIRS.extractor, "src", "core", "vdp.ts");
    const contractsVdpState = path.join(repoRoot, PACKAGE_DIRS.contracts, "src", "vdp-state.ts");
    expect(fs.existsSync(runtimeVdp)).toBe(true);
    expect(fs.existsSync(contractsVdpState)).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, PACKAGE_DIRS.extractor, "src", "oracle", "vdp-golden.ts"))).toBe(true);
    const runtimeSource = fs.readFileSync(runtimeVdp, "utf8");
    expect(runtimeSource).toContain("export class GenesisVdp");
    expect(runtimeSource).toContain("export function drawVdpStateToCanvas");
    expect(runtimeSource).not.toMatch(/from\s+["'](?:node:|fs|path|crypto)/);
    const extractorSource = fs.readFileSync(extractorVdp, "utf8");
    expect(extractorSource).toContain('from "@ai-gen-reverser/runtime/core/vdp.js"');
    expect(extractorSource).not.toContain("class GenesisVdp");
    for (const pkg of ["contracts", "runtime", "sdk", "studio", "builder"] as WorkspaceName[]) {
      for (const file of walkTypeScriptFiles(path.join(repoRoot, PACKAGE_DIRS[pkg], "src"))) {
        const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
        expect(
          specs.some((spec) => spec.includes("vdp-golden")),
          `${path.relative(repoRoot, file)} импортирует vdp-golden вне oracle`,
        ).toBe(false);
      }
    }
  });
});
