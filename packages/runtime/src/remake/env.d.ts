// Виртуальный модуль, который генерирует scripts/build-web.mjs: встроенный pack и data URL ассетов.
declare module "virtual:remake-bundle" {
  export interface RemakeBundle {
    pack: unknown | null;
    assets: Record<string, string>;
  }
  export const bundle: RemakeBundle;
}
