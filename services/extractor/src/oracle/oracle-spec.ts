// Этап 9.1: зафиксированный dev-эталон (headless-оракул) для сверки нашего эмулятора.
// Оракул — внешний dev-инструмент, НЕ часть продукта (Runtime/Remake Pack/Base Pack) и
// не должен попадать в браузерные сборки. Лицензия Genesis Plus GX — некоммерческая.

export const ORACLE_SPEC = {
  id: "genesis-plus-gx",
  schemaVersion: 1,
  role: "dev-oracle",
  includedInProduct: false,
  engine: "Genesis Plus GX",
  upstream: {
    repository: "https://github.com/libretro/Genesis-Plus-GX",
    commit: "51348f65738b0c75f4b8b4488fbc67645e3769af",
    romdevRepository: "https://github.com/monteslu/romdev",
  },
  package: {
    name: "romdev-core-gpgx",
    version: "0.15.3",
    integrity:
      "sha512-KkiHjJr4IpxtiHaj4GzO+7yBA9/V40MZNK/J2Syh1hOUzaSDE4vhHGTkiD5gCmzdLZtgqinOBzIDSPfTj+4IIA==",
    tarballUrl: "https://registry.npmjs.org/romdev-core-gpgx/-/romdev-core-gpgx-0.15.3.tgz",
    shasum: "23e992a9939822497d0e22971a8a5898b780c070",
    wasmSha256: "51ca41461f94031d8404a8bdbabeed22e4e06ca3c4d386591e0920df5e938dbc",
    glueSha256: "b4944858da3fc011f85333e787ed7dcd31d16fc6ea52b1d92985f0df2435bf0a",
  },
  core: {
    libraryName: "Genesis Plus GX",
    libraryVersion: "v1.7.4 162c343",
    apiVersion: 1,
  },
  license: {
    id: "LicenseRef-Genesis-Plus-GX-NonCommercial",
    name: "Genesis Plus GX license (non-commercial)",
    url: "https://github.com/libretro/Genesis-Plus-GX/blob/master/LICENSE.txt",
    nonCommercial: true,
    devOnly: true,
    bundledInProduct: false,
    note:
      "Free for non-commercial use; redistribution may not be sold or used in a commercial product. " +
      "Dev-only oracle; never bundled into Runtime, Remake Pack, Base Pack or published web builds.",
  },
} as const;

export type OracleSpec = typeof ORACLE_SPEC;

export interface OraclePinObserved {
  packageVersion: string;
  wasmSha256: string;
  glueSha256: string;
  libraryName?: string;
  libraryVersion?: string;
  apiVersion?: number;
}

export class OraclePinError extends Error {
  readonly mismatches: string[];

  constructor(mismatches: string[]) {
    super(`Oracle pin mismatch: ${mismatches.join("; ")}`);
    this.name = "OraclePinError";
    this.mismatches = [...mismatches];
  }
}

export class OracleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleError";
  }
}

export class OracleUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleUnavailableError";
  }
}

/** Проверяет версию npm-пакета и SHA-256 его wasm/glue-файлов по зафиксированному spec. */
export function collectOraclePackagePinMismatches(
  packageVersion: string,
  wasmSha256: string,
  glueSha256: string,
  spec: Pick<OracleSpec, "package"> = ORACLE_SPEC,
): string[] {
  const mismatches: string[] = [];
  if (packageVersion !== spec.package.version) {
    mismatches.push(`package version ${packageVersion} != pinned ${spec.package.version}`);
  }
  const wasm = wasmSha256.toLowerCase();
  if (wasm !== spec.package.wasmSha256) {
    mismatches.push(`wasm sha256 ${wasm} != pinned ${spec.package.wasmSha256}`);
  }
  const glue = glueSha256.toLowerCase();
  if (glue !== spec.package.glueSha256) {
    mismatches.push(`glue sha256 ${glue} != pinned ${spec.package.glueSha256}`);
  }
  return mismatches;
}

/** Проверяет идентичность самого libretro-ядра (library name/version/api). */
export function collectOracleCorePinMismatches(
  libraryName: string,
  libraryVersion: string,
  apiVersion: number,
  spec: Pick<OracleSpec, "core"> = ORACLE_SPEC,
): string[] {
  const mismatches: string[] = [];
  if (libraryName !== spec.core.libraryName) {
    mismatches.push(`core library "${libraryName}" != pinned "${spec.core.libraryName}"`);
  }
  if (libraryVersion !== spec.core.libraryVersion) {
    mismatches.push(`core version "${libraryVersion}" != pinned "${spec.core.libraryVersion}"`);
  }
  if (apiVersion !== spec.core.apiVersion) {
    mismatches.push(`libretro api ${apiVersion} != pinned ${spec.core.apiVersion}`);
  }
  return mismatches;
}

/** Полная проверка версии/лицензионно-зафиксированной идентичности оракула. */
export function collectOraclePinMismatches(
  observed: Required<OraclePinObserved>,
  spec: OracleSpec = ORACLE_SPEC,
): string[] {
  return [
    ...collectOraclePackagePinMismatches(observed.packageVersion, observed.wasmSha256, observed.glueSha256, spec),
    ...collectOracleCorePinMismatches(observed.libraryName, observed.libraryVersion, observed.apiVersion, spec),
  ];
}

export function validateOraclePin(observed: Required<OraclePinObserved>, spec: OracleSpec = ORACLE_SPEC): void {
  const mismatches = collectOraclePinMismatches(observed, spec);
  if (mismatches.length > 0) throw new OraclePinError(mismatches);
}
