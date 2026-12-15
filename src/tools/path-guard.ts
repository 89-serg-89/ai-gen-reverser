import * as path from "path";

/** Корень workspace: в Docker /app/workspace (cwd=/app), на хосте ./workspace */
export function getWorkspaceRoot(): string {
  return path.resolve(process.env.WORKSPACE_PATH || path.join(process.cwd(), "workspace"));
}

/** Корень приложения: /app в контейнере, корень репы на хосте */
export function getAppRoot(): string {
  return path.resolve(process.env.APP_ROOT || process.cwd());
}

/** target внутри root (лексически, ".." нормализуется). Symlink-escape закрывает Docker. */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Абсолютный путь, если он внутри workspace, иначе null */
export function resolveInsideWorkspace(filePath: string, cwd: string = process.cwd()): string | null {
  const abs = path.resolve(cwd, filePath);
  return isInside(getWorkspaceRoot(), abs) ? abs : null;
}
