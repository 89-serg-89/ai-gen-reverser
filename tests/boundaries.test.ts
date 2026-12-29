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
    for (const rel of ["games/index.ts", "games/generic.ts", "validation.ts", "project-session.ts"]) {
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

  it("12.2: звуковое железо/тракт/AudioWorklet/HLE в Runtime, Extractor — тонкий реэкспорт", () => {
    const runtimeCore = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "core");
    const files = [
      "genesis-audio-core.ts",
      "genesis-audio-hardware.ts",
      "audio-worklet.ts",
      "sound-driver-hle.ts",
      "ym2612.ts",
      "sn76489.ts",
    ];
    for (const file of files) {
      const abs = path.join(runtimeCore, file);
      expect(fs.existsSync(abs), `${file} отсутствует`).toBe(true);
      const source = fs.readFileSync(abs, "utf8");
      expect(source, `${file} импортирует Node-builtins`).not.toMatch(
        /from\s+["'](?:node:|fs|path|crypto|os|child_process)/,
      );
    }
    const coreSource = fs.readFileSync(path.join(runtimeCore, "genesis-audio-core.ts"), "utf8");
    // Фабрика встраивается в AudioWorklet через Function.toString: никаких импортов.
    expect(coreSource).not.toMatch(/\bfrom\s+["'][^"']+["']/);
    expect(coreSource).not.toMatch(/^\s*import\s/m);
    expect(coreSource).toContain("export function createGenesisAudioCore");
    expect(coreSource).not.toContain("export class Ym2612");
    expect(coreSource).not.toContain("export class Sn76489");
    const hardwareSource = fs.readFileSync(path.join(runtimeCore, "genesis-audio-hardware.ts"), "utf8");
    expect(hardwareSource).toContain("export function frameStartSample");
    expect(hardwareSource).toContain("export function samplesForCycles");
    const workletSource = fs.readFileSync(path.join(runtimeCore, "audio-worklet.ts"), "utf8");
    expect(workletSource).toContain("export function createGenesisAudioWorkletSource");
    expect(workletSource).toContain("export async function attachGenesisAudioWorklet");
    expect(workletSource).toContain("createGenesisAudioCore.toString()");
    const hleSource = fs.readFileSync(path.join(runtimeCore, "sound-driver-hle.ts"), "utf8");
    expect(hleSource).toContain("export class HleZ80SoundDriver");
    expect(hleSource).toContain("scheduleFrame(frame: number)");

    const extractorYm = fs.readFileSync(path.join(PACKAGE_DIRS.extractor, "src", "core", "ym2612.ts"), "utf8");
    const extractorPsg = fs.readFileSync(path.join(PACKAGE_DIRS.extractor, "src", "core", "sn76489.ts"), "utf8");
    expect(extractorYm).toContain('from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js"');
    expect(extractorYm).not.toContain("class Ym2612");
    expect(extractorPsg).toContain('from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js"');
    expect(extractorPsg).not.toContain("class Sn76489");
    const extractorSound = fs.readFileSync(
      path.join(PACKAGE_DIRS.extractor, "src", "core", "genesis-sound.ts"),
      "utf8",
    );
    const runtimeSound = fs.readFileSync(path.join(PACKAGE_DIRS.runtime, "src", "core", "genesis-sound.ts"), "utf8");
    expect(runtimeSound).toContain("GenesisAudioHardware");
    expect(runtimeSound).not.toContain("class Ym2612");
    expect(runtimeSound).not.toContain("class Sn76489");
    expect(runtimeSound).not.toContain("AUDIO_HIGH_PASS_CUTOFF_HZ");
    expect(extractorSound).toContain('from "@ai-gen-reverser/runtime/core/genesis-sound.js"');
  });

  it("12.3: ввод/регионы/SRAM/save state в Runtime и contracts, Extractor использует подпути Runtime", () => {
    const runtimeCore = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "core");
    const runtimeFiles = ["genesis-region.ts", "genesis-controller.ts", "genesis-sram.ts"];
    for (const file of runtimeFiles) {
      const abs = path.join(runtimeCore, file);
      expect(fs.existsSync(abs), `${file} отсутствует`).toBe(true);
      const source = fs.readFileSync(abs, "utf8");
      expect(source, `${file} содержит Node-builtins`).not.toMatch(
        /from\s+["'](?:node:|fs|path|crypto|os|child_process)/,
      );
      expect(source, `${file} содержит DOM/Node-глобалы`).not.toMatch(
        /\b(?:document|window|navigator|process|Buffer)\b/,
      );
    }
    expect(fs.readFileSync(path.join(runtimeCore, "genesis-region.ts"), "utf8")).toContain(
      "export function cyclesPerFrameForRegion",
    );
    expect(fs.readFileSync(path.join(runtimeCore, "genesis-controller.ts"), "utf8")).toContain(
      "export class GenesisControllerPad",
    );
    expect(fs.readFileSync(path.join(runtimeCore, "genesis-sram.ts"), "utf8")).toContain(
      "export class GenesisSram",
    );
    const saveStateSchema = path.join(repoRoot, PACKAGE_DIRS.contracts, "src", "remake-save-state.ts");
    expect(fs.existsSync(saveStateSchema)).toBe(true);
    const saveStateSource = fs.readFileSync(saveStateSchema, "utf8");
    expect(saveStateSource).toContain("export const remakeSaveStateSchema");
    expect(saveStateSource).toContain("export type RemakeSaveState");
    expect(saveStateSource).not.toMatch(/from\s+["'](?:node:|fs|path|crypto|os|child_process)/);
    const inputSource = fs.readFileSync(
      path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "remake", "input.ts"),
      "utf8",
    );
    expect(inputSource).toContain("INPUT_X");
    expect(inputSource).toContain("INPUT_MODE");
    const gameRuntimeSource = fs.readFileSync(
      path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "remake", "game-runtime.ts"),
      "utf8",
    );
    expect(gameRuntimeSource).toContain("saveState(): RemakeSaveState");
    expect(gameRuntimeSource).toContain("loadState(input: unknown)");
    const extractorHle = fs.readFileSync(path.join(PACKAGE_DIRS.extractor, "src", "core", "hle-genesis.ts"), "utf8");
    const extractorEmulator = fs.readFileSync(
      path.join(PACKAGE_DIRS.extractor, "src", "core", "m68k-emulator.ts"),
      "utf8",
    );
    expect(extractorEmulator).toContain('@ai-gen-reverser/runtime/core/genesis-controller.js');
    expect(extractorEmulator).toContain('@ai-gen-reverser/runtime/core/genesis-sram.js');
    expect(extractorEmulator).toContain('@ai-gen-reverser/runtime/core/genesis-region.js');
    expect(extractorEmulator).not.toContain("class GenesisControllerPad");
    expect(extractorEmulator).not.toContain("class GenesisSram");
    expect(extractorHle).toContain('@ai-gen-reverser/runtime/core/hle-genesis.js');
    const runtimeHle = fs.readFileSync(path.join(runtimeCore, "hle-genesis.ts"), "utf8");
    expect(runtimeHle).toContain("class GenesisHleSystem");
    expect(runtimeHle).toContain("genesis-controller.js");
    expect(runtimeHle).toContain("genesis-sram.js");
    expect(runtimeHle).toContain("./genesis-region.js");
  });

  it("12.4: точное ядро исполняется в Runtime (HLE + WASM + native-сессия), Extractor — реэкспорт Z80/звука/HLE", () => {
    const runtimeCore = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "core");
    const runtimeRemake = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "remake");
    const extractorCore = path.join(repoRoot, PACKAGE_DIRS.extractor, "src", "core");
    const requiredRuntime = [
      path.join(runtimeCore, "z80.ts"),
      path.join(runtimeCore, "genesis-sound.ts"),
      path.join(runtimeCore, "hle-genesis.ts"),
      path.join(runtimeCore, "native-core-wasm.ts"),
      path.join(runtimeCore, "native-core-session.ts"),
      path.join(runtimeRemake, "native-assets.ts"),
      path.join(runtimeRemake, "native-audio.ts"),
    ];
    for (const abs of requiredRuntime) {
      expect(fs.existsSync(abs), `${path.relative(repoRoot, abs)} отсутствует`).toBe(true);
      const source = fs.readFileSync(abs, "utf8");
      expect(source, `${path.relative(repoRoot, abs)} тянет Node-builtins`).not.toMatch(
        /\b(?:from|import)\s*\(?\s*["'](?:node:|fs|path|crypto|os|child_process|http|https|vm)/,
      );
      expect(source, `${path.relative(repoRoot, abs)} содержит DOM/Node-глобалы`).not.toMatch(
        /\b(?:document|window|navigator|process|Buffer)\b/,
      );
    }
    // Runtime не содержит M68k-эмулятора/интерпретатора: только ABI-загрузчик WASM и HLE-сессия.
    const sessionSource = fs.readFileSync(path.join(runtimeCore, "native-core-session.ts"), "utf8");
    expect(sessionSource).toContain("export class NativeCoreSession");
    expect(sessionSource).not.toMatch(/m68k-emulator|M68kState/);
    const wasmSource = fs.readFileSync(path.join(runtimeCore, "native-core-wasm.ts"), "utf8");
    expect(wasmSource).toContain("export function loadNativeCoreWasm");
    expect(wasmSource).toContain("new WebAssembly.Module");
    // Extractor оставляет тонкие реэкспорты, без дублирования моделей Z80/звука/HLE.
    for (const [file, target] of [
      ["z80.ts", "@ai-gen-reverser/runtime/core/z80.js"],
      ["genesis-sound.ts", "@ai-gen-reverser/runtime/core/genesis-sound.js"],
      ["hle-genesis.ts", "@ai-gen-reverser/runtime/core/hle-genesis.js"],
    ] as const) {
      const source = fs.readFileSync(path.join(extractorCore, file), "utf8");
      expect(source).toContain(`export * from "${target}"`);
      expect(source).not.toContain("export class");
    }
    // Main подключает exact-core, VDP-рендер и переключатель fidelity/remake.
    const mainSource = fs.readFileSync(path.join(runtimeRemake, "main.ts"), "utf8");
    expect(mainSource).toContain("NativeCoreSession");
    expect(mainSource).toContain("loadNativeCoreAssets");
    expect(mainSource).toContain("drawVdpFrameToCanvas");
    expect(mainSource).toContain('"fidelity"');
    expect(mainSource).toContain("mode-button");
    // Контракт: сцена native и образ ROM в exact-core.
    const remakePackSource = fs.readFileSync(path.join(PACKAGE_DIRS.contracts, "src", "remake-pack.ts"), "utf8");
    expect(remakePackSource).toContain("export const remakeNativeSceneSchema");
    expect(remakePackSource).toContain('"native"');
    const exactCoreSource = fs.readFileSync(path.join(PACKAGE_DIRS.contracts, "src", "exact-core.ts"), "utf8");
    expect(exactCoreSource).toContain("romImage");
  });

  it("12.5: headless/перф/бюджеты и браузерный корпус на своих местах, без Node/DOM в Runtime", () => {
    const runtimeCore = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "core");
    const runtimeRemake = path.join(repoRoot, PACKAGE_DIRS.runtime, "src", "remake");
    const extractorOracle = path.join(repoRoot, PACKAGE_DIRS.extractor, "src", "oracle");
    const builderSrc = path.join(repoRoot, PACKAGE_DIRS.builder, "src");
    const headlessPath = path.join(runtimeRemake, "native-headless.ts");
    expect(fs.existsSync(headlessPath), "runtime/remake/native-headless.ts отсутствует").toBe(true);
    const headlessSource = fs.readFileSync(headlessPath, "utf8");
    expect(headlessSource).toContain("export function runNativeHeadless");
    expect(headlessSource).toContain("export const MAX_HEADLESS_FRAMES");
    expect(headlessSource).not.toMatch(
      /\b(?:from|import)\s*\(?\s*["'](?:node:|fs|path|crypto|os|child_process|http|https|vm)/,
    );
    expect(headlessSource).not.toMatch(/\b(?:document|window|navigator|process|Buffer)\b/);
    const mainSource = fs.readFileSync(path.join(runtimeRemake, "main.ts"), "utf8");
    expect(mainSource).toContain("runNativeHeadless");
    expect(mainSource).toContain("MAX_HEADLESS_FRAMES");
    expect(mainSource).toContain('params.get("headless") === "1"');
    expect(mainSource).toContain("getHeadlessReport");
    // Батч-оптимизация сессии и VDP-граница строки.
    const sessionSource = fs.readFileSync(path.join(runtimeCore, "native-core-session.ts"), "utf8");
    expect(sessionSource).toContain("getCycles");
    expect(sessionSource).toContain("maxCycles");
    const vdpSource = fs.readFileSync(path.join(runtimeCore, "vdp.ts"), "utf8");
    expect(vdpSource).toContain("cyclesUntilNextLineBoundary");
    // Браузерный корпус живёт в Extractor (ROM/компиляция) и использует Runtime headless-драйвер.
    const browserCorpusSource = fs.readFileSync(
      path.join(extractorOracle, "browser-corpus.ts"),
      "utf8",
    );
    expect(browserCorpusSource).toContain(
      'from "@ai-gen-reverser/runtime/remake/native-headless.js"',
    );
    expect(browserCorpusSource).toContain("compileLinkedCore");
    expect(browserCorpusSource).not.toContain("NativeCoreSession");
    // Бюджеты и runtime-only фильтрация base-core ассетов — в Builder.
    const buildSource = fs.readFileSync(path.join(builderSrc, "remake-build.ts"), "utf8");
    expect(buildSource).toContain("DEFAULT_REMAKE_WEB_BUDGETS");
    expect(buildSource).toContain("evaluateRemakeWebBudgets");
    expect(buildSource).toContain("withinBudget");
  });

  it("15.0a: Playwright — только dev E2E-обвязка (scripts/tests), без импортов из packages/services", () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["test:e2e"]).toBeDefined();
    expect(rootPkg.scripts?.["e2e:install"]).toBeDefined();
    expect(rootPkg.dependencies?.["playwright-core"]).toBeUndefined();
    expect(rootPkg.devDependencies?.["playwright-core"]).toBeDefined();
    for (const rel of [
      "scripts/browser-harness.mjs",
      "scripts/fetch-browser.mjs",
      "tests/browser-e2e.test.ts",
      "vitest.e2e.config.ts",
    ]) {
      expect(fs.existsSync(path.join(repoRoot, rel)), `${rel} отсутствует`).toBe(true);
    }
    const gitignore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("workspace/browsers/");

    for (const pkg of Object.keys(PACKAGE_DIRS) as WorkspaceName[]) {
      const pkgDir = path.join(repoRoot, PACKAGE_DIRS[pkg]);
      const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const field of ["dependencies", "optionalDependencies", "devDependencies"] as const) {
        expect(manifest[field]?.["playwright-core"], `${pkg} не должен зависеть от playwright-core`).toBeUndefined();
        expect(manifest[field]?.["playwright"], `${pkg} не должен зависеть от playwright`).toBeUndefined();
        expect(manifest[field]?.["@playwright/test"], `${pkg} не должен зависеть от @playwright/test`).toBeUndefined();
      }
      for (const file of walkTypeScriptFiles(path.join(pkgDir, "src"))) {
        const rel = path.relative(repoRoot, file).split(path.sep).join("/");
        const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
        expect(
          specs.some((spec) => spec === "playwright" || spec.startsWith("playwright/") || spec.startsWith("playwright-core") || spec.startsWith("@playwright/")),
          `${rel} импортирует Playwright (запрещено в packages/services)`,
        ).toBe(false);
      }
    }
    // Браузерный тест не попадает в быстрый `npm test` (отдельный гейт test:e2e).
    const vitestConfig = fs.readFileSync(path.join(repoRoot, "vitest.config.ts"), "utf8");
    expect(vitestConfig).toContain("tests/browser-e2e.test.ts");
  });

  it("15.0b: MCP-сервер верификации — только dev (scripts/tests/opencode.json), без зависимостей в packages/services", () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.dependencies?.["@modelcontextprotocol/sdk"]).toBeUndefined();
    expect(rootPkg.devDependencies?.["@modelcontextprotocol/sdk"]).toBeDefined();
    for (const rel of ["scripts/mcp-browser.mjs", "tests/mcp-verify.test.ts"]) {
      expect(fs.existsSync(path.join(repoRoot, rel)), `${rel} отсутствует`).toBe(true);
    }
    const opencode = JSON.parse(fs.readFileSync(path.join(repoRoot, "opencode.json"), "utf8")) as {
      mcp?: Record<string, { type?: string; command?: string[]; enabled?: boolean }>;
    };
    const browserVerify = opencode.mcp?.["browser-verify"];
    expect(browserVerify?.type).toBe("local");
    expect(browserVerify?.enabled).not.toBe(false);
    expect(browserVerify?.command?.join(" ")).toContain("scripts/mcp-browser.mjs");

    for (const pkg of Object.keys(PACKAGE_DIRS) as WorkspaceName[]) {
      const pkgDir = path.join(repoRoot, PACKAGE_DIRS[pkg]);
      const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const field of ["dependencies", "optionalDependencies", "devDependencies"] as const) {
        expect(
          manifest[field]?.["@modelcontextprotocol/sdk"],
          `${pkg} не должен зависеть от @modelcontextprotocol/sdk`,
        ).toBeUndefined();
      }
      for (const file of walkTypeScriptFiles(path.join(pkgDir, "src"))) {
        const rel = path.relative(repoRoot, file).split(path.sep).join("/");
        const specs = extractImportSpecifiers(fs.readFileSync(file, "utf8"));
        expect(
          specs.some((spec) => spec === "@modelcontextprotocol/sdk" || spec.startsWith("@modelcontextprotocol/sdk/")),
          `${rel} импортирует MCP SDK (запрещено в packages/services)`,
        ).toBe(false);
      }
    }
    // MCP-сервер переиспользует обвязку 15.0a и не дублирует Playwright-запуск.
    const mcpSource = fs.readFileSync(path.join(repoRoot, "scripts", "mcp-browser.mjs"), "utf8");
    expect(mcpSource).toContain("./browser-harness.mjs");
    expect(mcpSource).not.toMatch(/from\s+["']playwright/);
    expect(mcpSource).toContain("WORKSPACE_PATH");
    // Браузерные MCP-сценарии исключены из быстрого npm test и входят в гейт test:e2e.
    const fastConfig = fs.readFileSync(path.join(repoRoot, "vitest.config.ts"), "utf8");
    const e2eConfig = fs.readFileSync(path.join(repoRoot, "vitest.e2e.config.ts"), "utf8");
    expect(fastConfig).toContain("tests/mcp-verify.test.ts");
    expect(e2eConfig).toContain("tests/browser-e2e.test.ts");
    expect(e2eConfig).toContain("tests/mcp-verify.test.ts");
    // Zod-схема StudioEdit в MCP-обёртке не должна отставать от Studio.
    const editLiteralTypes = (source: string): string[] =>
      [...source.matchAll(/z\.literal\("([^"]+)"\)/g)].map((match) => match[1]!).sort();
    const studioEditSource = fs.readFileSync(
      path.join(repoRoot, "services", "studio", "src", "studio-edit.ts"),
      "utf8",
    );
    expect(editLiteralTypes(mcpSource)).toEqual(editLiteralTypes(studioEditSource));
  });

  it("15.5: отдельные сервисы/HTTP и Registry отложены до появления реальных потребителей", () => {
    // Решение 15.5 (knowledge/service-extraction.md): новых сервисов/пакетов и Registry не заводим.
    const serviceDirs = fs
      .readdirSync(path.join(repoRoot, "services"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const packageDirs = fs
      .readdirSync(path.join(repoRoot, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(serviceDirs).toEqual(["builder", "extractor", "studio"]);
    expect(packageDirs).toEqual(["contracts", "runtime", "sdk"]);
    expect(fs.existsSync(path.join(repoRoot, "services", "registry"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "packages", "registry"))).toBe(false);

    // Сетевые Node-builtins допустимы только в локальном Studio (только `http`-сервер);
    // серверных фреймворков/БД/HTTP-клиентов нет.
    const networkBuiltins = new Set(["http", "https", "http2", "net", "dgram", "tls", "dns", "dns/promises"]);
    const allowedNetworkBuiltins: Partial<Record<WorkspaceName, Set<string>>> = { studio: new Set(["http"]) };
    const forbiddenDeps = [
      "express",
      "fastify",
      "@fastify/websocket",
      "@fastify/cors",
      "ws",
      "socket.io",
      "socket.io-client",
      "koa",
      "hono",
      "@hono/node-server",
      "restify",
      "polka",
      "micro",
      "http-server",
      "axios",
      "got",
      "node-fetch",
      "undici",
      "better-sqlite3",
      "sqlite3",
      "sqlite",
      "pg",
      "mysql2",
      "redis",
      "ioredis",
      "@grpc/grpc-js",
    ];
    const manifests: Array<{ label: string; manifest: Record<string, Record<string, string> | undefined> }> = [
      {
        label: "package.json",
        manifest: JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<
          string,
          Record<string, string> | undefined
        >,
      },
    ];
    for (const pkg of Object.keys(PACKAGE_DIRS) as WorkspaceName[]) {
      manifests.push({
        label: `${PACKAGE_DIRS[pkg]}/package.json`,
        manifest: JSON.parse(
          fs.readFileSync(path.join(repoRoot, PACKAGE_DIRS[pkg], "package.json"), "utf8"),
        ) as Record<string, Record<string, string> | undefined>,
      });
    }
    for (const { label, manifest } of manifests) {
      for (const field of ["dependencies", "optionalDependencies", "devDependencies"] as const) {
        for (const dep of Object.keys(manifest[field] ?? {})) {
          expect(forbiddenDeps, `${label} не должен зависеть от ${dep} (15.5 отложен)`).not.toContain(dep);
        }
      }
    }

    // Проверяем пакеты/сервисы и корневую CLI-композицию `src/`: сетевой код допустим только в Studio.
    const scannedSources: Array<{ label: WorkspaceName | "src"; dir: string }> = [
      { label: "src", dir: path.join(repoRoot, "src") },
      ...(Object.keys(PACKAGE_DIRS) as WorkspaceName[]).map((pkg) => ({
        label: pkg,
        dir: path.join(repoRoot, PACKAGE_DIRS[pkg], "src"),
      })),
    ];
    for (const { label, dir } of scannedSources) {
      for (const file of walkTypeScriptFiles(dir)) {
        const rel = path.relative(repoRoot, file).split(path.sep).join("/");
        const content = fs.readFileSync(file, "utf8");
        for (const spec of extractImportSpecifiers(content)) {
          const bare = spec.startsWith("node:") ? spec.slice("node:".length) : spec;
          const rootBare = bare.split("/")[0];
          if (networkBuiltins.has(bare) || networkBuiltins.has(rootBare)) {
            const allowed = label !== "src" ? allowedNetworkBuiltins[label] : undefined;
            expect(allowed?.has(bare), `${rel} импортирует сетевой builtin ${spec} вне разрешённого локального Studio`).toBe(
              true,
            );
          }
        }
        // Обход статических импортов: require/getBuiltinModule сетевых builtins и сервер вне Studio.
        expect(content, `${rel} подключает сетевой builtin в обход import`).not.toMatch(
          /\b(?:require|getBuiltinModule)\s*\(\s*["'](?:node:)?(?:http|https?|http2|net|dgram|tls|dns)(?:\/[a-z]+)?["']/,
        );
        if (label !== "studio") {
          expect(content, `${rel} создаёт сетевой сервер вне Studio`).not.toMatch(
            /\b(?:createServer|WebSocketServer)\s*\(/,
          );
        }
      }
    }

    // Корневой src/ проверяется на сетевые builtins/серверы наравне с пакетами (кроме Studio).
    // Документированное решение и триггеры переоткрытия на месте и проиндексированы.
    const extractionDoc = fs.readFileSync(path.join(repoRoot, "knowledge", "service-extraction.md"), "utf8");
    expect(extractionDoc).toContain("# Отдельные сервисы/HTTP и Registry (шаг 15.5 — отложено)");
    expect(extractionDoc).toContain("**Статус:** шаг 15.5 закрыт решением **отложить**");
    expect(extractionDoc).toContain("## Триггеры (когда возвращаться к 15.5)");
    for (const trigger of [
      "Внешний потребитель вне монорепозитория",
      "Необходимость независимого развёртывания/изоляции процессов",
      "Общее разделяемое состояние",
      "Registry:",
    ]) {
      expect(extractionDoc, `нет триггера переоткрытия: ${trigger}`).toContain(trigger);
    }
    expect(fs.readFileSync(path.join(repoRoot, "knowledge", "README.md"), "utf8")).toContain(
      "service-extraction.md",
    );
  });
});
