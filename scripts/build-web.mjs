// Этап 7.1: статическая сборка браузерного рантайма ремейка (npm run build:web).
// Требует предварительный `npm run build`: импортирует services/builder/dist/remake-export.js,
// экспортирует Remake Pack из workspace/extracted/<game>/remake/pack.json и
// встраивает пак + ассеты (data URL) в один IIFE-бандл dist/web/runtime.js.
// dist/web/index.html открывается без сервера, Node.js и ROM.

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { build } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// REMAKE_OUT_DIR — для E2E/локальных проверок синтетической фикстуры без перезаписи dist/web.
const outDir = process.env.REMAKE_OUT_DIR
  ? path.resolve(process.env.REMAKE_OUT_DIR)
  : path.resolve(repoRoot, "dist", "web");
const game = process.argv[2] ?? process.env.REMAKE_GAME ?? "dune";

const exportModulePath = path.resolve(repoRoot, "services", "builder", "dist", "remake-export.js");
if (!fs.existsSync(exportModulePath)) {
  console.error("services/builder/dist/remake-export.js not found. Run 'npm run build' first.");
  process.exit(1);
}
const { exportRemakePack } = await import(pathToFileURL(exportModulePath).href);
const { createRemakeModsVitePlugin } = await import(
  pathToFileURL(path.resolve(repoRoot, "services", "builder", "dist", "remake-mods-bundle.js")).href
);

let embeddedBundle = { pack: null, assets: {} };
try {
  const result = await exportRemakePack({ game });
  const assets = {};
  for (const asset of result.pack.assets) {
    const abs = path.join(result.absoluteRemakeDir, ...asset.path.split("/"));
    const data = fs.readFileSync(abs);
    assets[asset.path] = `data:${asset.mediaType};base64,${data.toString("base64")}`;
  }
  embeddedBundle = { pack: result.pack, assets };
  console.log(
    `Remake pack embedded: ${result.packPath} (${result.pack.assets.length} asset(s), ${result.pack.scenes.length} scene(s))`,
  );
} catch (error) {
  console.warn(
    `Remake pack export failed for '${game}': ${error instanceof Error ? error.message : String(error)}`,
  );
  console.warn("Building runtime shell without an embedded pack. Run 'node dist/index.js remake <game>' first.");
}

const virtualBundleId = "virtual:remake-bundle";
const virtualGameId = "virtual:remake-game";
const virtualBundlePlugin = {
  name: "remake-virtual-bundle",
  resolveId(id) {
    if (id === virtualBundleId) return `\0${virtualBundleId}`;
    // Этап 8.4: адаптеры игры (Dune/generic) принадлежат Studio и подключаются на сборке.
    if (id === virtualGameId) {
      return path.resolve(repoRoot, "services", "studio", "src", "games", "index.ts");
    }
    return null;
  },
  load(id) {
    if (id === `\0${virtualBundleId}`) {
      return `export const bundle = ${JSON.stringify(embeddedBundle)};`;
    }
    return null;
  },
};

await build({
  configFile: false,
  root: repoRoot,
  logLevel: "warn",
  plugins: [virtualBundlePlugin, createRemakeModsVitePlugin(embeddedBundle, { repoRoot })],
  build: {
    outDir,
    // dist/web также содержит скомпилированный веб-просмотрщик (dist/web/server.js из tsc):
    // не очищаем каталог целиком, перезаписываем только runtime.js/index.html.
    emptyOutDir: false,
    target: "es2022",
    sourcemap: false,
    lib: {
      entry: path.resolve(repoRoot, "packages/runtime/src/remake/main.ts"),
      name: "RemakeRuntime",
      formats: ["iife"],
      fileName: () => "runtime.js",
    },
  },
});

const templatePath = path.resolve(repoRoot, "packages", "runtime", "src", "remake", "index.html");
const template = fs.readFileSync(templatePath, "utf-8");
const html = template.replace("<!-- RUNTIME_SCRIPT -->", '<script src="./runtime.js"></script>');
fs.writeFileSync(path.join(outDir, "index.html"), html, "utf-8");

console.log(`Static remake runtime: ${path.relative(repoRoot, outDir).split(path.sep).join("/")}/index.html`);
