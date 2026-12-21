/**
 * Independent golden-vector metadata for Kosinski/Nemesis/Enigma decompression.
 *
 * Compressed streams are real Sega Genesis assets from `sonicretro/s1disasm`
 * (commit b98f6637dd691cabcd18de1126a7b13425f32219). The asset bytes themselves are NOT
 * committed (no licensed ROM data in the repository). For local golden verification place
 * the three files in `workspace/roms/sonic/golden/` (gitignored) or point `SONIC_GOLDEN_PATH`
 * at a directory containing them. Without the files the golden suites are skipped.
 *
 * Expected decoded lengths/SHA-256 were produced by the independent reference implementations
 * listed per vector (not by `src/core/gfx.ts`):
 *  - Kosinski: Clownacy/accurate-kosinski `lib/kosinski-decompress.c`
 *  - Nemesis: Clownacy/clownnemesis `decompress.c`
 *  - Enigma: flamewing/mdcomp `src/lib/enigma.cc`
 */

import * as fs from "fs";
import * as path from "path";

export interface CompressionGoldenMeta {
  name: string;
  sourcePath: string;
  sourceCommit: string;
  referenceDecoder: string;
  fileName: string;
  compressedLength: number;
  expectedLength: number;
  expectedSha256: string;
}

export interface CompressionGoldenVector extends CompressionGoldenMeta {
  compressed: Buffer;
}

export interface CompressionGoldenSet {
  kosinski: CompressionGoldenVector;
  nemesis: CompressionGoldenVector;
  enigma: CompressionGoldenVector;
}

export const KOSINSKI_GOLDEN_META: CompressionGoldenMeta = {
  name: "kosinski_sonic1_flowers_at_ending",
  sourcePath: "artkos/Flowers at Ending.kos",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "Clownacy/accurate-kosinski lib/kosinski-decompress.c @45abe26a5882ef27a18f3f0052b6ef063bbbc3a8",
  fileName: "Flowers at Ending.kos",
  compressedLength: 1424,
  expectedLength: 4096,
  expectedSha256: "57d4e74b9efb1cb2c1bfdfa1fbba6100ecded7e824a07206867850d7e89c71f1",
};

export const NEMESIS_GOLDEN_META: CompressionGoldenMeta = {
  name: "nemesis_sonic1_sega_logo_rev00_xor",
  sourcePath: "artnem/Sega Logo (REV00).nem",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "Clownacy/clownnemesis decompress.c @7abcddc7e220f33c1e03ccaecb46a0c0323182c8",
  fileName: "Sega Logo (REV00).nem",
  compressedLength: 1121,
  expectedLength: 3936,
  expectedSha256: "e996d8ee5dee5c9f6f32079050c067e2761b7d06fd77f2f2e6c2169eeffd1d80",
};

export const ENIGMA_GOLDEN_META: CompressionGoldenMeta = {
  name: "enigma_sonic1_sega_logo_rev00",
  sourcePath: "tilemaps/Sega Logo (REV00).eni",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "flamewing/mdcomp src/lib/enigma.cc @72c6df405a75d322c5b3722da46c3abb864d3793",
  fileName: "Sega Logo (REV00).eni",
  compressedLength: 248,
  expectedLength: 2624,
  expectedSha256: "66fe58bf7aada73b6fcd5e557f73f699e47e3f604e9bb2dd5b3f3ce6d770fb09",
};

/**
 * Loads the three compressed golden assets from `workspace/roms/sonic/golden/`
 * (resolved from `process.cwd()`, intentionally independent of `WORKSPACE_PATH`) or from
 * `SONIC_GOLDEN_PATH` when set. Returns `null` if any of the files is missing; performs no
 * decoding and no length/hash validation (the tests do that).
 */
export function loadGoldenCompression(): CompressionGoldenSet | null {
  const envPath = process.env.SONIC_GOLDEN_PATH;
  const dir = envPath
    ? path.resolve(process.cwd(), envPath)
    : path.join(process.cwd(), "workspace", "roms", "sonic", "golden");

  const load = (meta: CompressionGoldenMeta): CompressionGoldenVector | null => {
    const filePath = path.join(dir, meta.fileName);
    if (!fs.existsSync(filePath)) return null;
    return { ...meta, compressed: fs.readFileSync(filePath) };
  };

  const kosinski = load(KOSINSKI_GOLDEN_META);
  const nemesis = load(NEMESIS_GOLDEN_META);
  const enigma = load(ENIGMA_GOLDEN_META);
  if (!kosinski || !nemesis || !enigma) return null;
  return { kosinski, nemesis, enigma };
}
