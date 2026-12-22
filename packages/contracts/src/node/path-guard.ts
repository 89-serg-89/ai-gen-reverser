import * as fs from "fs/promises";
import * as path from "path";

/** Корень workspace: в Docker /app/workspace (cwd=/app), на хосте ./workspace */
export function getWorkspaceRoot(): string {
  return path.resolve(process.env.WORKSPACE_PATH || path.join(process.cwd(), "workspace"));
}

/** Корень приложения: /app в контейнере, корень репы на хосте */
export function getAppRoot(): string {
  return path.resolve(process.env.APP_ROOT || process.cwd());
}

/** target внутри root (лексически, ".." нормализуется). */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Абсолютный путь, если он внутри workspace, иначе null */
export function resolveInsideWorkspace(filePath: string, cwd: string = process.cwd()): string | null {
  const abs = path.resolve(cwd, filePath);
  return isInside(getWorkspaceRoot(), abs) ? abs : null;
}

/**
 * Проверяет существующий файл внутри workspace с учётом symlink/junction:
 * лексический путь должен быть внутри workspace, а realpath — внутри realpath(workspace).
 * Возвращает лексический абсолютный путь (безопасный для передачи в r2 и т.п.).
 */
export async function resolveExistingInsideWorkspace(filePath: string, label = "path"): Promise<string> {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new Error(`${label} is required`);
  }
  const candidate = resolveInsideWorkspace(filePath);
  if (!candidate) throw new Error(`${label} must be inside workspace: ${filePath}`);

  const realWorkspace = await resolveRealPath(getWorkspaceRoot());
  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`${label} not found: ${filePath}`);
    throw error;
  }
  if (!isInside(realWorkspace, realCandidate)) {
    throw new Error(`${label} escapes workspace via symlink: ${filePath}`);
  }
  return candidate;
}

/**
 * Проверяет, что outputPath (относительно workspace или абсолютный) находится
 * внутри workspace/extracted/ и не выходит за него через symlink/junction.
 * Возвращает абсолютный лексический путь, безопасный для записи.
 */
export async function resolveExtractedOutputPath(outputPath: string): Promise<string> {
  const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
  const workspaceRelative = path.isAbsolute(outputPath)
    ? outputPath
    : path.resolve(getWorkspaceRoot(), outputPath);
  const cwdRelative = resolveInsideWorkspace(outputPath);
  const candidate = isInside(extractedRoot, workspaceRelative) ? workspaceRelative : cwdRelative;
  if (!candidate || !isInside(extractedRoot, candidate)) {
    throw new Error(`outputPath must be inside workspace/extracted: ${outputPath}`);
  }
  const realRoot = await resolveRealPath(extractedRoot);
  const realOut = await resolveRealPath(candidate);
  if (!isInside(realRoot, realOut)) {
    throw new Error(`outputPath escapes workspace/extracted via symlink: ${outputPath}`);
  }
  return candidate;
}

/**
 * Раскрывает существующие симлинки в ближайшем существующем предке пути.
 * Для несуществующего файла возвращает реальный путь родителя + оставшиеся сегменты.
 * Нужен для защиты от symlink/junction-escape за пределы разрешённых зон.
 */
export async function resolveRealPath(fullPath: string): Promise<string> {
  let current = fullPath;
  const tail: string[] = [];

  while (true) {
    try {
      const real = await fs.realpath(current);
      return path.join(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) throw new Error(`Dangling symlink is not allowed: ${current}`);
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code !== "ENOENT") throw lstatError;
      }
      const parent = path.dirname(current);
      if (parent === current) return fullPath;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}
