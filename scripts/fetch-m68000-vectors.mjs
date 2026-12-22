#!/usr/bin/env node
// Downloads the pinned SingleStepTests/m68000 v1 vectors (MIT) into gitignored workspace/test-suites.
// Source: https://github.com/SingleStepTests/m68000 (commit below); generated from MAME's 68000 core.
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const M68000_SUITE = {
  repo: "https://github.com/SingleStepTests/m68000",
  commit: "64b253116a3de04aaac4346c43680960dc9b67e5",
  license: "MIT",
};

const FILES = `ABCD ADD.b ADD.l ADD.w ADDA.l ADDA.w ADDX.b ADDX.l ADDX.w AND.b AND.l AND.w ANDItoCCR ANDItoSR ASL.b ASL.l ASL.w ASR.b ASR.l ASR.w BCHG BCLR BSET BSR BTST Bcc CHK CLR.b CLR.l CLR.w CMP.b CMP.l CMP.w CMPA.l CMPA.w DBcc DIVS DIVU EOR.b EOR.l EOR.w EORItoCCR EORItoSR EXG EXT.l EXT.w ILLEGAL_LINEA ILLEGAL_LINEF JMP JSR LEA LINK LSL.b LSL.l LSL.w LSR.b LSR.l LSR.w MOVE.b MOVE.l MOVE.q MOVE.w MOVEA.l MOVEA.w MOVEM.l MOVEM.w MOVEP.l MOVEP.w MOVEfromSR MOVEfromUSP MOVEtoCCR MOVEtoSR MOVEtoUSP MULS MULU NBCD NEG.b NEG.l NEG.w NEGX.b NEGX.l NEGX.w NOP NOT.b NOT.l NOT.w OR.b OR.l OR.w ORItoCCR ORItoSR PEA RESET ROL.b ROL.l ROL.w ROR.b ROR.l ROR.w ROXL.b ROXL.l ROXL.w ROXR.b ROXR.l ROXR.w RTE RTR RTS SBCD STOP SUB.b SUB.l SUB.w SUBA.l SUBA.w SUBX.b SUBX.l SUBX.w SWAP Scc TAS TRAP TRAPV TST.b TST.l TST.w UNLINK`
  .split(/\s+/)
  .filter(Boolean);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const suitePath = process.env.M68000_SUITE_PATH || process.env.M68000_SUITE_DIR;
const destRoot = suitePath
  ? path.resolve(suitePath)
  : path.join(repoRoot, "workspace", "test-suites", "m68000", "v1");
const NOTICE = [
  "SingleStepTests/m68000 v1 JSON vectors",
  `Source: ${M68000_SUITE.repo}`,
  `Commit: ${M68000_SUITE.commit}`,
  "License: MIT (test vectors generated with MAME's microcoded 68000 core).",
  "Mirrors: raw.githubusercontent.com, cdn.jsdelivr.net, github.com (first reachable one wins).",
  "Override the mirror list with M68000_SUITE_BASE_URL (full v1 base URL including commit).",
  "This directory is generated, gitignored and must not be committed.",
  "",
].join("\n");

const DEFAULT_BASE_URLS = [
  `https://raw.githubusercontent.com/SingleStepTests/m68000/${M68000_SUITE.commit}/v1`,
  `https://cdn.jsdelivr.net/gh/SingleStepTests/m68000@${M68000_SUITE.commit}/v1`,
  `https://github.com/SingleStepTests/m68000/raw/${M68000_SUITE.commit}/v1`,
];
const baseUrlOverride = (process.env.M68000_SUITE_BASE_URL || "").trim();
const BASE_URLS = baseUrlOverride
  ? [baseUrlOverride.replace(/\/+$/, "")]
  : DEFAULT_BASE_URLS;
const REQUEST_TIMEOUT_MS = 60_000;
const ATTEMPTS_PER_URL = 3;
const RETRY_DELAY_MS = 500;
const CONCURRENCY = 8;
const VECTOR_MAGIC = 0x1a3f5d71;

/**
 * Проверяет структуру `.json.bin` (magic + count + границы всех записей), чтобы не принять
 * обрезанный/битый ответ за готовый файл. Формат совпадает с tests/helpers/m68000-suite.ts.
 */
export function validateVectorBytes(bytes) {
  let offset = 0;
  const requireBytes = (count) => {
    if (count < 0 || offset + count > bytes.length) {
      throw new Error(`truncated vector file at byte ${offset}`);
    }
  };
  const u8 = () => {
    requireBytes(1);
    return bytes[offset++];
  };
  const u32 = () => {
    requireBytes(4);
    const value = bytes.readUInt32LE(offset);
    offset += 4;
    return value;
  };
  const skip = (count) => {
    requireBytes(count);
    offset += count;
  };
  const skipState = () => {
    skip(8); // numbytes + state magic
    skip(19 * 4); // d0-d7, a0-a6, usp, ssp, sr, pc (a7 chosen by SR.S)
    skip(8); // prefetch
    const ramWords = u32();
    if (ramWords > bytes.length) throw new Error("invalid RAM word count");
    skip(ramWords * 6);
  };

  if (u32() !== VECTOR_MAGIC) throw new Error("invalid m68000 vector magic");
  const vectorCount = u32();
  if (vectorCount === 0) throw new Error("no vectors in file");
  for (let i = 0; i < vectorCount; i++) {
    skip(16); // test header + name header
    const nameLength = u32();
    if (nameLength > bytes.length) throw new Error("invalid vector name length");
    skip(nameLength);
    skipState();
    skipState();
    skip(8); // transactions header
    skip(4); // numCycles
    const transactionCount = u32();
    if (transactionCount > bytes.length) throw new Error("invalid transaction count");
    for (let j = 0; j < transactionCount; j++) {
      const type = u8();
      skip(4); // cycles
      if (type !== 0) skip(20); // fc, addr, data, UDS, LDS
    }
  }
  return vectorCount;
}

async function exists(file) {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}

async function isValidExisting(file) {
  try {
    if ((await stat(file)).size < 100) return false;
    return validateVectorBytes(await readFile(file)) > 0;
  } catch {
    return false;
  }
}

let tempCounter = 0;

async function writeAtomic(target, bytes) {
  const temp = `${target}.${process.pid}.${++tempCounter}.tmp`;
  try {
    await writeFile(temp, bytes);
    await unlink(target).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function fetchWithRetry(url) {
  let lastError;
  for (let attempt = 1; attempt <= ATTEMPTS_PER_URL; attempt++) {
    if (attempt > 1) await delay(RETRY_DELAY_MS * (attempt - 1));
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.retryable = isTransientStatus(response.status);
        throw error;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length < 100) throw new Error(`response too small (${bytes.length} bytes)`);
      try {
        validateVectorBytes(bytes);
      } catch (error) {
        error.retryable = false;
        throw error;
      }
      return bytes;
    } catch (error) {
      lastError = error;
      if (error && typeof error === "object" && error.retryable === false) break;
    }
  }
  throw lastError;
}

async function download(name) {
  const errors = [];
  for (const base of BASE_URLS) {
    const url = `${base}/${encodeURIComponent(name)}.json.bin`;
    try {
      return await fetchWithRetry(url);
    } catch (error) {
      let host = base;
      try {
        host = new URL(base).host;
      } catch {
        // base URL может быть без схемы — печатаем как есть
      }
      errors.push(`${host}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(errors.join("; "));
}

let next = 0;
const failures = [];
async function worker() {
  while (next < FILES.length) {
    const name = FILES[next++];
    const target = path.join(destRoot, `${name}.json.bin`);
    if (await isValidExisting(target)) continue;
    if (await exists(target)) await unlink(target).catch(() => {});
    try {
      const bytes = await download(name);
      await writeAtomic(target, bytes);
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await mkdir(destRoot, { recursive: true });
  await writeFile(path.join(destRoot, "NOTICE.txt"), NOTICE, "utf-8");
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  console.log(`M68000 suite vectors: ${FILES.length - failures.length}/${FILES.length} in ${destRoot}`);
  if (failures.length > 0) {
    console.error(`Failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}
