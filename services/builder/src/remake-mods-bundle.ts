// Этап 8.6: Vite-плагин виртуального модуля `virtual:remake-mods` для SDK v0.
// Компилирует исходники обработчиков хуков из `pack.mods.hooks` (handler/asset)
// в отдельные TS-модули бандла и отдаёт их карту id→функция в `createModHost`.
// Runtime не выполняет eval: код хуков становится частью IIFE-сборки (CSP 'self').

import * as path from "path";
import type { Plugin } from "vite";

export interface RemakeModsPluginBundle {
  pack: unknown | null;
  assets?: Record<string, string>;
}

export interface RemakeModsPluginOptions {
  /** Корень репозитория для резолва @ai-gen-reverser/sdk (по умолчанию process.cwd()). */
  repoRoot?: string;
}

interface HookModuleEntry {
  index: number;
  id: string;
  name: string;
  source: string | null;
}

function decodeDataUrlText(url: string): string | null {
  if (!url.startsWith("data:")) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (!meta.includes(";base64")) {
    try {
      return decodeURIComponent(payload);
    } catch {
      return null;
    }
  }
  try {
    return Buffer.from(payload, "base64").toString("utf-8");
  } catch {
    return null;
  }
}

/**
 * Нормализует исходник обработчика хука в ES-модуль:
 * - готовый модуль с `export` используется как есть;
 * - голая функция/стрелка экспортируется как default;
 * - скрипт без export — default из одноимённой функции (если объявлена).
 */
function singleFunctionDeclarationEnds(source: string): boolean {
  if (!/^(?:async\s+)?function\b/.test(source)) return false;
  let index = source.indexOf("{");
  if (index < 0) return false;
  let depth = 0;
  let quote: string | null = null;
  for (; index < source.length; index++) {
    const char = source[index]!;
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const nl = source.indexOf("\n", index);
      if (nl < 0) return false;
      index = nl;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) return false;
      index = end + 1;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return source.slice(index + 1).trim().length === 0;
    }
  }
  return false;
}

export function normalizeRemakeHookSource(source: string, hookName: string): string {
  const trimmed = source.trim();
  if (trimmed.length === 0) return "export default undefined;\n";
  if (/\bexport\b/.test(trimmed)) return `${source}\n`;
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(hookName) ? hookName : "handler";
  const arrowLike =
    !/^(?:async\s+)?function\b/.test(trimmed) &&
    /^(?:\(|async\s*\(|async\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.test(
      trimmed,
    );
  if ((arrowLike || singleFunctionDeclarationEnds(trimmed))) {
    return `export default (\n${source}\n);\n`;
  }
  return `${source}\nexport default (typeof ${identifier} === "function" ? ${identifier} : undefined);\n`;
}

function readHookEntries(bundle: RemakeModsPluginBundle): HookModuleEntry[] {
  const pack = bundle.pack as { mods?: { hooks?: unknown } } | null | undefined;
  const rawHooks = Array.isArray(pack?.mods?.hooks) ? (pack!.mods!.hooks as unknown[]) : [];
  return rawHooks.map((raw, index) => {
    const hook = (raw !== null && typeof raw === "object" ? raw : {}) as {
      id?: unknown;
      name?: unknown;
      handler?: unknown;
      asset?: unknown;
    };
    const id = typeof hook.id === "string" ? hook.id : "";
    const name = typeof hook.name === "string" ? hook.name : "";
    let source: string | null = null;
    if (typeof hook.handler === "string" && hook.handler.trim().length > 0) {
      source = hook.handler;
    } else if (typeof hook.asset === "string") {
      const url = bundle.assets?.[hook.asset];
      if (typeof url === "string") source = decodeDataUrlText(url);
    }
    return {
      index,
      id,
      name,
      source: source !== null ? normalizeRemakeHookSource(source, name) : null,
    };
  });
}

function buildModsModuleSource(entries: HookModuleEntry[]): string {
  const lines: string[] = [];
  lines.push(`import { createModHost } from "@ai-gen-reverser/sdk";`);
  for (const entry of entries) {
    if (entry.source === null) continue;
    lines.push(`import * as __hook${entry.index} from "virtual:remake-hook-${entry.index}";`);
  }
  lines.push(`function __pick(mod, name) {`);
  lines.push(`  if (!mod) return undefined;`);
  lines.push(`  if (name && typeof mod[name] === "function") return mod[name];`);
  lines.push(`  if (typeof mod.default === "function") return mod.default;`);
  lines.push(`  for (const key of Object.keys(mod)) {`);
  lines.push(`    if (key !== "default" && typeof mod[key] === "function") return mod[key];`);
  lines.push(`  }`);
  lines.push(`  return undefined;`);
  lines.push(`}`);
  lines.push(`const __handlers = Object.create(null);`);
  for (const entry of entries) {
    if (entry.source === null) continue;
    lines.push(
      `__handlers[${JSON.stringify(entry.id)}] = __pick(__hook${entry.index}, ${JSON.stringify(entry.name)});`,
    );
  }
  lines.push(`export function createRemakeMods(options) {`);
  lines.push(
    `  return createModHost({ pack: options.pack, assets: options.assets, handlers: __handlers });`,
  );
  lines.push(`}`);
  lines.push("");
  return lines.join("\n");
}

/**
 * Возвращает Vite-плагин, подставляющий `virtual:remake-mods` и `virtual:remake-hook-<n>`.
 * Используется сборщиком (`buildRemakeWeb`), `scripts/build-web.mjs` и headless-тестами.
 */
export function createRemakeModsVitePlugin(
  bundle: RemakeModsPluginBundle,
  options: RemakeModsPluginOptions = {},
): Plugin {
  const entries = readHookEntries(bundle);
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const builderManifest = path.resolve(repoRoot, "services", "builder", "package.json");
  const modsModuleSource = buildModsModuleSource(entries);
  const hookSources = new Map<number, string>();
  for (const entry of entries) {
    if (entry.source !== null) hookSources.set(entry.index, entry.source);
  }
  const modsVirtualId = "virtual:remake-mods";
  const hookIdPattern = /^virtual:remake-hook-(\d+)$/;
  const sdkSpecifier = "@ai-gen-reverser/sdk";

  return {
    name: "remake-mods-virtual-modules",
    async resolveId(id: string) {
      if (id === modsVirtualId) return `\0${modsVirtualId}`;
      const match = hookIdPattern.exec(id);
      if (match) return `\0virtual:remake-hook-${match[1]}.ts`;
      // Резолвим SDK через пакетную зависимость builder (@ai-gen-reverser/sdk),
      // а не по жёсткому пути packages/sdk/dist.
      if (id === sdkSpecifier || id.startsWith(`${sdkSpecifier}/`)) {
        const resolved = await this.resolve(id, builderManifest, { skipSelf: true });
        if (resolved) return resolved;
        throw new Error(
          `Remake mods bundle: cannot resolve '${id}' from ${builderManifest} (check builder's @ai-gen-reverser/sdk dependency)`,
        );
      }
      return null;
    },
    load(id: string) {
      if (id === `\0${modsVirtualId}`) return modsModuleSource;
      const match = /^\0virtual:remake-hook-(\d+)\.ts$/.exec(id);
      if (match) {
        const source = hookSources.get(Number(match[1]));
        return source ?? "export default undefined;\n";
      }
      return null;
    },
  };
}
