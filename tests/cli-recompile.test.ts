import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { parseNativeCoreManifestJson } from "@ai-gen-reverser/extractor/core/m68k-native-core.js";
import { parseLinkedCoreManifestJson } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { parseM68kLinkedProgramJson } from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";
import { parseExactCoreArtifactJson } from "@ai-gen-reverser/contracts/exact-core.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

function runCli(args: string[]) {
  return spawnSync(process.execPath, [distEntry, ...args], {
    cwd: repoRoot,
    env: { ...process.env, WORKSPACE_PATH: ws.root },
    encoding: "utf-8",
  });
}

describe("CLI recompile (11.1 AOT)", () => {
  it("compiles default reset entry to IR/TS/WASM artifacts inside extracted", () => {
    const run = runCli(["recompile", ws.romPath]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/Native core \(recompile\): 1 function/);
    const coreDir = path.join(ws.root, "extracted", "test", "core");
    const manifestPath = path.join(coreDir, "native-core.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = parseNativeCoreManifestJson(fs.readFileSync(manifestPath, "utf-8"));
    expect(manifest.functions).toHaveLength(1);
    const fn = manifest.functions[0];
    expect(fn.entryAddress).toBe(0x200);
    expect(fn.instructionCount).toBe(128);
    expect(fs.existsSync(path.join(coreDir, fn.irFile))).toBe(true);
    expect(fs.existsSync(path.join(coreDir, fn.typescriptFile))).toBe(true);
    expect(fs.existsSync(path.join(coreDir, fn.wasmFile))).toBe(true);
    const wasm = fs.readFileSync(path.join(coreDir, fn.wasmFile));
    expect(WebAssembly.validate(wasm as unknown as BufferSource)).toBe(true);
    expect(fn.wasmBytes).toBe(wasm.length);
    // explicit address/count overrides the reset vector
    const explicit = runCli(["recompile", ws.romPath, "0x200", "3"]);
    expect(explicit.status).toBe(0);
    const manifest2 = parseNativeCoreManifestJson(fs.readFileSync(manifestPath, "utf-8"));
    expect(manifest2.functions[0].instructionCount).toBe(3);
  });

  it("supports --from-code-map and rejects output outside extracted", () => {
    const fromMap = runCli(["recompile", ws.romPath, "--from-code-map", "--max-functions", "2"]);
    expect(fromMap.status).toBe(0);
    const manifestPath = path.join(ws.root, "extracted", "test", "core", "native-core.json");
    const manifest = parseNativeCoreManifestJson(fs.readFileSync(manifestPath, "utf-8"));
    expect(manifest.functions.length).toBeGreaterThanOrEqual(1);
    expect(manifest.functions.length).toBeLessThanOrEqual(2);

    const bad = runCli(["recompile", ws.romPath, "0x200", "3", "--output", "roms/evil"]);
    expect(bad.status).toBe(1);
    expect(`${bad.stdout}${bad.stderr}`).toMatch(/extracted/);
    expect(fs.existsSync(path.join(ws.root, "roms", "evil"))).toBe(false);

    const badAddress = runCli(["recompile", ws.romPath, "0x201", "3"]);
    expect(badAddress.status).toBe(1);
    expect(badAddress.stderr).toMatch(/even/);

    const outOfRom = runCli(["recompile", ws.romPath, "0x50000", "3"]);
    expect(outOfRom.status).toBe(1);
    expect(outOfRom.stderr).toMatch(/outside ROM/);

    const positionalWithMap = runCli(["recompile", ws.romPath, "0x200", "3", "--from-code-map"]);
    expect(positionalWithMap.status).toBe(1);
    expect(positionalWithMap.stderr).toMatch(/not used with --from-code-map/);
  });

  it("runs linked core on HLE devices with --link --run and validates options", () => {
    // Синтетический ROM с бесконечным циклом на 0x200 (без rts/сентинела).
    const loopRom = Buffer.alloc(0x400);
    loopRom.writeUInt32BE(0x00fffffc, 0);
    loopRom.writeUInt32BE(0x00000200, 4);
    loopRom.writeUInt16BE(0x60fe, 0x200); // bra.s *
    const loopPath = path.join(ws.root, "roms", "loop.gen");
    fs.writeFileSync(loopPath, loopRom);

    const run = runCli(["recompile", loopPath, "--link", "--run", "1", "--no-ram-discovery"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Linked core \(recompile --link\): 1 function/);
    expect(run.stdout).toMatch(/HLE run: 1 frame\(s\), \d+ step\(s\), \d+ cycle\(s\), stop=frame-limit/);
    expect(run.stdout).toMatch(/exceptions=0/);
    expect(run.stdout).toMatch(/HLE fallback: used=false, instructions=0, reasons=none, selfModifiedRam=false/);
    expect(run.stdout).toMatch(/HLE state: pc=0x/);

    const vectorRun = runCli(["recompile", loopPath, "--link", "--run", "1", "--no-ram-discovery", "--vector", "--no-fallback"]);
    expect(vectorRun.status, vectorRun.stderr).toBe(0);
    expect(vectorRun.stdout).toMatch(/HLE run: 1 frame\(s\).*exceptions=0/);

    const vectorWithoutRun = runCli(["recompile", loopPath, "--link", "--vector"]);
    expect(vectorWithoutRun.status).toBe(1);
    expect(vectorWithoutRun.stderr).toMatch(/--vector is only used with --run/);

    const fallbackWithoutRun = runCli(["recompile", loopPath, "--link", "--no-fallback"]);
    expect(fallbackWithoutRun.status).toBe(1);
    expect(fallbackWithoutRun.stderr).toMatch(/--no-fallback is only used with --run/);

    const vectorWithoutLink = runCli(["recompile", loopPath, "--vector"]);
    expect(vectorWithoutLink.status).toBe(1);
    expect(vectorWithoutLink.stderr).toMatch(/--vector is only used with --link --run/);

    const missingLink = runCli(["recompile", loopPath, "--run", "1"]);
    expect(missingLink.status).toBe(1);
    expect(missingLink.stderr).toMatch(/--run is only used with --link/);

    const badFrames = runCli(["recompile", loopPath, "--link", "--run", "0"]);
    expect(badFrames.status).toBe(1);
    expect(badFrames.stderr).toMatch(/--run requires an integer frame count in 1\.\.600/);

    const regionWithoutRun = runCli(["recompile", loopPath, "--link", "--region", "pal"]);
    expect(regionWithoutRun.status).toBe(1);
    expect(regionWithoutRun.stderr).toMatch(/--region is only used with --run/);

    const badRegion = runCli(["recompile", loopPath, "--link", "--run", "1", "--region", "secam"]);
    expect(badRegion.status).toBe(1);
    expect(badRegion.stderr).toMatch(/--region must be 'ntsc' or 'pal'/);
  });

  it("links the whole program with --link and writes linked-core artifacts inside extracted", () => {
    const run = runCli(["recompile", ws.romPath, "--link", "--no-ram-discovery"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Linked core \(recompile --link\): 1 function/);

    const coreDir = path.join(ws.root, "extracted", "test", "core");
    const manifest = parseLinkedCoreManifestJson(
      fs.readFileSync(path.join(coreDir, "linked-core.json"), "utf-8"),
    );
    expect(manifest.entryAddress).toBe(0x200);
    expect(manifest.counts).toMatchObject({
      functions: 1,
      instructions: 3,
      ramFunctions: 0,
      jumpTables: 0,
      indirectSites: 0,
    });
    expect(manifest.files.linkedIr.file).toBe("program.linked.json");
    expect(manifest.files.typescript.file).toBe("program.linked.ts");
    expect(manifest.files.wasm.file).toBe("program.linked.wasm");
    const linked = parseM68kLinkedProgramJson(
      fs.readFileSync(path.join(coreDir, manifest.files.linkedIr.file), "utf-8"),
    );
    expect(linked.functions[0]!.instructions.map((inst) => inst.kind)).toEqual(["nop", "moveq", "rts"]);
    expect(manifest.files.linkedIr.sha256).toHaveLength(64);
    const wasm = fs.readFileSync(path.join(coreDir, manifest.files.wasm.file));
    expect(wasm.length).toBe(manifest.files.wasm.bytes);
    expect(WebAssembly.validate(wasm as unknown as BufferSource)).toBe(true);

    // Этап 11.5: рядом пишется exact-core.json с картой функций и ссылкой на linked-core.
    const exactCore = parseExactCoreArtifactJson(
      fs.readFileSync(path.join(coreDir, "exact-core.json"), "utf-8"),
    );
    expect(exactCore.linkedCore.contentHash).toBe(manifest.contentHash);
    expect(exactCore.linkedCore.manifest.bytes).toBe(
      Buffer.byteLength(fs.readFileSync(path.join(coreDir, "linked-core.json"), "utf-8")),
    );
    expect(exactCore.functions).toHaveLength(1);
    expect(exactCore.functions[0]).toMatchObject({
      entryAddress: 0x200,
      implementation: "native",
    });
    expect(exactCore.counts).toEqual(manifest.counts);

    const withAddress = runCli(["recompile", ws.romPath, "0x200", "--link"]);
    expect(withAddress.status).toBe(1);
    expect(withAddress.stderr).toMatch(/not used with --link/);
    const withMap = runCli(["recompile", ws.romPath, "--link", "--from-code-map"]);
    expect(withMap.status).toBe(1);
    expect(withMap.stderr).toMatch(/not used with --link/);
    const noLinkFlag = runCli(["recompile", ws.romPath, "--no-ram-discovery"]);
    expect(noLinkFlag.status).toBe(1);
    expect(noLinkFlag.stderr).toMatch(/only used with --link/);
    const escaped = runCli(["recompile", ws.romPath, "--link", "--output", "roms/evil"]);
    expect(escaped.status).toBe(1);
    expect(fs.existsSync(path.join(ws.root, "roms", "evil"))).toBe(false);
  });
});
