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
