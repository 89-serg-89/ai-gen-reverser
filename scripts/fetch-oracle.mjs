#!/usr/bin/env node
// Этап 9.1: устанавливает dev-only headless-эталон (Genesis Plus GX WASM) в gitignored
// workspace/oracle/<package> с проверкой integrity/shasum и SHA-256 wasm/glue.
// Эталон не является зависимостью продукта (нет в package.json/package-lock/Docker-образе)
// и распространяется под некоммерческой лицензией Genesis Plus GX.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { fileURLToPath, pathToFileURL } from "url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const specPath = path.join(repoRoot, "services", "extractor", "dist", "oracle", "oracle-spec.js");
if (!fs.existsSync(specPath)) {
  console.error("Не найден собранный oracle-spec. Запустите 'npm run build' (или 'npm run oracle:install').");
  process.exit(1);
}
const { ORACLE_SPEC } = await import(pathToFileURL(specPath).href);
const pkg = ORACLE_SPEC.package;
const workspaceRoot = process.env.WORKSPACE_PATH
  ? path.resolve(process.env.WORKSPACE_PATH)
  : path.join(repoRoot, "workspace");
const oracleRoot = path.join(workspaceRoot, "oracle");
const targetDir = path.join(oracleRoot, pkg.name);
const force = process.argv.includes("--force");

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function readCString(block, offset, length) {
  const end = block.indexOf(0, offset);
  const stop = end === -1 || end > offset + length ? offset + length : end;
  return block.subarray(offset, stop).toString("utf8");
}

function verifyPackageDir(dir) {
  const problems = [];
  const packageJsonPath = path.join(dir, "package.json");
  if (!fs.existsSync(packageJsonPath)) return { ok: false, problems: ["нет package.json"] };
  try {
    const version = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")).version;
    if (version !== pkg.version) problems.push(`версия ${version} != ${pkg.version}`);
  } catch (error) {
    problems.push(`битый package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const wasmPath = path.join(dir, "wasm", "genesis_plus_gx_libretro.wasm");
  const gluePath = path.join(dir, "wasm", "genesis_plus_gx_libretro.js");
  if (!fs.existsSync(wasmPath)) problems.push("нет wasm");
  else if (sha256(fs.readFileSync(wasmPath)) !== pkg.wasmSha256) problems.push("wasm sha256 mismatch");
  if (!fs.existsSync(gluePath)) problems.push("нет glue js");
  else if (sha256(fs.readFileSync(gluePath)) !== pkg.glueSha256) problems.push("glue sha256 mismatch");
  return { ok: problems.length === 0, problems };
}

function extractPackageTarball(tarball, destDir) {
  const tar = zlib.gunzipSync(tarball);
  const destRoot = path.resolve(destDir);
  let offset = 0;
  let files = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeText = readCString(header, 124, 12).trim();
    const size = Number.parseInt(sizeText || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`Неверный размер tar-записи: ${name}`);
    const type = String.fromCharCode(header[156] === 0 ? 0x30 : header[156]);
    const dataStart = offset + 512;
    if (dataStart + size > tar.length) throw new Error(`Обрыв tar-архива на ${name}`);
    if (!name.startsWith("package/")) throw new Error(`Неожиданная запись вне package/: ${name}`);
    const rel = name.slice("package/".length);
    if (rel.length > 0) {
      const segments = rel.split("/");
      if (
        rel.includes("\\") ||
        rel.includes("\0") ||
        rel.startsWith("/") ||
        segments.some((segment) => segment === "" || segment === "." || segment === "..")
      ) {
        throw new Error(`Небезопасный путь в tar: ${name}`);
      }
      const outPath = path.resolve(destRoot, ...segments);
      if (!outPath.startsWith(`${destRoot}${path.sep}`)) throw new Error(`Путь выходит за dest: ${name}`);
      if (type === "0") {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, tar.subarray(dataStart, dataStart + size));
        files++;
      } else if (type === "5") {
        fs.mkdirSync(outPath, { recursive: true });
      } else {
        throw new Error(`Неподдерживаемый тип tar-записи '${type}' для ${name}`);
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

if (fs.existsSync(targetDir) && !force) {
  const verification = verifyPackageDir(targetDir);
  if (verification.ok) {
    console.log(`Оракул уже установлен и проверен: workspace/oracle/${pkg.name} (${pkg.name}@${pkg.version})`);
    console.log("Лицензия Genesis Plus GX (non-commercial), dev-only; в продукт не входит.");
    process.exit(0);
  }
  console.log(`Существующая установка не совпадает с пином (${verification.problems.join("; ")}), переустанавливаем...`);
}

console.log(`Загрузка ${pkg.name}@${pkg.version} из ${pkg.tarballUrl} ...`);
const response = await fetch(pkg.tarballUrl, { redirect: "follow" });
if (!response.ok) {
  console.error(`Ошибка загрузки: HTTP ${response.status}`);
  process.exit(1);
}
const tarball = Buffer.from(await response.arrayBuffer());
const integrity = `sha512-${crypto.createHash("sha512").update(tarball).digest("base64")}`;
if (integrity !== pkg.integrity) {
  console.error(`integrity mismatch: получено ${integrity}, ожидалось ${pkg.integrity}`);
  process.exit(1);
}
const shasum = crypto.createHash("sha1").update(tarball).digest("hex");
if (shasum !== pkg.shasum) {
  console.error(`shasum mismatch: получено ${shasum}, ожидалось ${pkg.shasum}`);
  process.exit(1);
}

fs.mkdirSync(oracleRoot, { recursive: true });
const stagingDir = path.join(oracleRoot, `.${pkg.name}-staging-${process.pid}`);
fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(stagingDir, { recursive: true });
try {
  const files = extractPackageTarball(tarball, stagingDir);
  const verification = verifyPackageDir(stagingDir);
  if (!verification.ok) throw new Error(`Проверка распакованного пакета не прошла: ${verification.problems.join("; ")}`);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, targetDir);
  fs.writeFileSync(
    path.join(oracleRoot, "ORACLE-NOTICE.txt"),
    [
      "Dev-only reference oracle — NOT part of the product, NOT committed to git.",
      `Engine: ${ORACLE_SPEC.engine} (${ORACLE_SPEC.core.libraryVersion}, libretro API ${ORACLE_SPEC.core.apiVersion})`,
      `Upstream: ${ORACLE_SPEC.upstream.repository} @ ${ORACLE_SPEC.upstream.commit}`,
      `Package: ${pkg.name}@${pkg.version}`,
      `Package integrity: ${pkg.integrity}`,
      `WASM sha256: ${pkg.wasmSha256}`,
      `Glue sha256: ${pkg.glueSha256}`,
      `License: ${ORACLE_SPEC.license.name} (${ORACLE_SPEC.license.url})`,
      `Restriction: ${ORACLE_SPEC.license.note}`,
      "",
    ].join("\n"),
    "utf8",
  );
  console.log(`Оракул установлен: workspace/oracle/${pkg.name} (${files} файлов, пакет и wasm/glue проверены)`);
  console.log("Лицензия Genesis Plus GX (non-commercial), dev-only; в продукт не входит (workspace/oracle/ в .gitignore).");
  console.log("Запуск: node dist/index.js oracle --status | node dist/index.js oracle <rom> [frames]");
} catch (error) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  console.error(`Установка оракула не удалась: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
