import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";

export const ROM_SIZE = 0x10000;
export const ENTRY_POINT = 0x200;
export const CODE_HEX = "4e7170004e75"; // nop; moveq #0,d0; rts
export const EXPECTED_CHECKSUM = 0x0ce6;

/** Синтетический Genesis ROM с валидным заголовком и чексуммой (без чужих бинарников в git) */
export function buildFixtureRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0x0); // initial SSP
  rom.writeUInt32BE(ENTRY_POINT, 0x4); // reset PC
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0x00000000, 0x1a0); // ROM start
  rom.writeUInt32BE(ROM_SIZE - 1, 0x1a4); // ROM end
  rom.writeUInt32BE(0x00ff0000, 0x1a8); // RAM start
  rom.writeUInt32BE(0x00ffffff, 0x1ac); // RAM end
  rom.write("JUE", 0x1f0, 3, "ascii");
  Buffer.from(CODE_HEX, "hex").copy(rom, 0x200);
  rom.writeUInt16BE(checksum(rom), 0x18e);
  return rom;
}

function checksum(rom: Buffer): number {
  let sum = 0;
  let i = 0x200;
  for (; i + 1 < rom.length; i += 2) sum += rom.readUInt16BE(i);
  if (i < rom.length) sum += rom[i] << 8;
  return sum & 0xffff;
}

/** Удаляет временный каталог best-effort: на Windows дочерние процессы могут временно держать файлы. */
export function removeDirQuietly(dir: string): void {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function makeTmpWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agr-test-"));
  fs.mkdirSync(path.join(root, "roms"), { recursive: true });
  const romPath = path.join(root, "roms", "test.gen");
  fs.writeFileSync(romPath, buildFixtureRom());
  return { root, romPath, cleanup: () => removeDirQuietly(root) };
}

export function hasRadare2(): boolean {
  try {
    return spawnSync("r2", ["-v"], { timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

export const DUNE_PATH = path.resolve(
  process.cwd(),
  "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen",
);
export const SONIC_PATH = path.resolve(
  process.cwd(),
  "workspace/roms/sonic/Sonic The Hedgehog (USA, Europe).gen",
);
export const REPO_WORKSPACE = path.resolve(process.cwd(), "workspace");
