import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { parseNativeCoreManifestJson } from "@ai-gen-reverser/extractor/core/m68k-native-core.js";
import { parseLinkedCoreManifestJson } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { parseM68kLinkedProgramJson } from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";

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
