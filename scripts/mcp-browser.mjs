#!/usr/bin/env node
// Этап 15.0b: dev-only MCP-сервер верификации продукта в настоящем браузере.
// Тонкая семантическая оболочка поверх обвязки 15.0a (`scripts/browser-harness.mjs`)
// и `__remakeDebug.*` рантайма. В продукт/Remake Pack/браузерную сборку не входит.
//
// Безопасность: сервер поднимает только собственный localhost-сервер (порт 0),
// работает только с путями внутри `workspace/` (через path-guard + realpath/symlink),
// не принимает произвольные URL/пути и не читает ROM/ассеты за пределами workspace.

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  REPO_ROOT,
  launchBrowser,
  openBrowserPage,
  waitForRemakeDebug,
  waitForRemakeReady,
  getRemakeDebugState,
  getCanvasDigest,
  takeElementScreenshot,
  startStaticServer,
  startStudioServer,
} from "./browser-harness.mjs";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BUTTONS = ["up", "down", "left", "right", "a", "b", "c", "start", "x", "y", "z", "mode"];
const MAX_HEADLESS_FRAMES = 28_000;
const MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024;

function workspaceRoot() {
  return path.resolve(process.env.WORKSPACE_PATH || path.join(REPO_ROOT, "workspace"));
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertIdentifier(value, label) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new Error(`${label} must be a safe identifier ([A-Za-z0-9][A-Za-z0-9._-]*)`);
  }
  return value;
}

async function realpathInside(rootAbs, targetAbs, label) {
  const realRoot = await fs.promises.realpath(rootAbs);
  let realTarget;
  try {
    realTarget = await fs.promises.realpath(targetAbs);
  } catch (error) {
    if (error && error.code === "ENOENT") throw new Error(`${label} not found`);
    throw error;
  }
  if (!isInside(realRoot, realTarget)) {
    throw new Error(`${label} escapes allowed directory via symlink`);
  }
  return realTarget;
}

async function resolveGameDir(game) {
  assertIdentifier(game, "game");
  const ws = workspaceRoot();
  const extractedRoot = path.join(ws, "extracted");
  const gameDir = path.join(extractedRoot, game);
  const realWs = await fs.promises.realpath(ws).catch(() => {
    throw new Error("workspace root not found");
  });
  const realExtracted = await realpathInside(realWs, extractedRoot, "workspace/extracted");
  const realGameDir = await realpathInside(realExtracted, gameDir, `game directory '${game}'`);
  const stat = await fs.promises.stat(realGameDir);
  if (!stat.isDirectory()) throw new Error(`game directory '${game}' is not a directory`);
  return { ws, realWs, extractedRoot, realExtracted, gameDir: realGameDir };
}

function formatText(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function formatError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }] };
}

function safeHandler(fn) {
  return async (args) => {
    try {
      return formatText(await fn(args ?? {}));
    } catch (error) {
      return formatError(error);
    }
  };
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function pngDimensions(buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") {
    throw new Error("screenshot did not produce a PNG");
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Проверяет, что путь назначения скриншота остаётся внутри workspace (без symlink-побега). */
async function resolveWorkspaceOutputPath(relPath) {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    throw new Error("screenshot path is required");
  }
  if (relPath.includes("\0")) throw new Error("screenshot path contains NUL");
  if (path.isAbsolute(relPath)) throw new Error("screenshot path must be relative to workspace");
  const ws = workspaceRoot();
  const realWs = await fs.promises.realpath(ws).catch(() => {
    throw new Error("workspace root not found");
  });
  const target = path.resolve(realWs, relPath);
  if (!isInside(realWs, target)) throw new Error("screenshot path must be inside workspace");
  if (!target.toLowerCase().endsWith(".png")) throw new Error("screenshot path must end with .png");
  // Проверяем ближайшего существующего предка на symlink-побег.
  let ancestor = path.dirname(target);
  while (true) {
    try {
      const realAncestor = await fs.promises.realpath(ancestor);
      if (!isInside(realWs, realAncestor)) throw new Error("screenshot path escapes workspace via symlink");
      break;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new Error("screenshot path has no existing ancestor");
        ancestor = parent;
        continue;
      }
      throw error;
    }
  }
  try {
    const stat = await fs.promises.lstat(target);
    if (stat.isSymbolicLink()) throw new Error("screenshot target must not be a symlink");
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  return { target, relative: path.relative(realWs, target).split(path.sep).join("/"), realWs };
}

const state = {
  server: null, // { target, game, handle, baseUrl }
  browser: null,
  session: null,
};

async function ensureBrowser() {
  if (state.browser && state.browser.isConnected()) return state.browser;
  state.browser = await launchBrowser();
  return state.browser;
}

async function closeSession() {
  if (!state.session) return false;
  const session = state.session;
  state.session = null;
  await session.close().catch(() => {});
  return true;
}

async function closeServer() {
  if (!state.server) return false;
  const current = state.server;
  state.server = null;
  await current.handle.close().catch(() => {});
  return true;
}

async function newPageSession() {
  await closeSession();
  const browser = await ensureBrowser();
  const session = await openBrowserPage(browser);
  session.page.setDefaultTimeout(30000);
  state.session = session;
  return session;
}

function appPath(server, game) {
  if (server.target === "studio") {
    assertIdentifier(game, "game");
    return `/remake/${encodeURIComponent(game)}/`;
  }
  return "/";
}

function buildOpenUrl({ server, game, mode, demo, headless, frames, audio, url }) {
  const base = new URL(server.baseUrl);
  const expectedPath = appPath(server, game);
  const target = new URL(expectedPath, base);
  if (mode !== undefined) target.searchParams.set("mode", mode);
  if (demo === true) target.searchParams.set("demo", "1");
  if (headless === true) {
    target.searchParams.set("headless", "1");
    target.searchParams.set("frames", String(frames ?? 3));
  }
  if (audio === true && headless === true) target.searchParams.set("audio", "1");
  if (url !== undefined) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("url must be a valid URL");
    }
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.port !== base.port) {
      throw new Error("Refusing foreign URL: only the MCP-owned localhost server is allowed");
    }
    if (parsed.pathname !== expectedPath) {
      throw new Error(`Refusing URL path '${parsed.pathname}': expected '${expectedPath}'`);
    }
    for (const key of parsed.searchParams.keys()) {
      if (!["mode", "demo", "headless", "frames", "audio"].includes(key)) {
        throw new Error(`Refusing unknown URL query parameter '${key}'`);
      }
    }
    for (const key of ["mode", "demo", "headless", "frames", "audio"]) {
      const value = parsed.searchParams.get(key);
      if (value === null) continue;
      if (key === "mode") {
        if (value !== "remake" && value !== "fidelity") throw new Error("url mode must be remake or fidelity");
        target.searchParams.set("mode", value);
      } else if (key === "demo" || key === "headless" || key === "audio") {
        if (value !== "0" && value !== "1") throw new Error(`url ${key} must be 0 or 1`);
        if (value === "1") target.searchParams.set(key, "1");
        else target.searchParams.delete(key);
      } else if (key === "frames") {
        if (!/^\d+$/.test(value)) throw new Error("url frames must be an integer");
        const parsedFrames = Number(value);
        if (parsedFrames < 1 || parsedFrames > MAX_HEADLESS_FRAMES) {
          throw new Error(`url frames must be in 1..${MAX_HEADLESS_FRAMES}`);
        }
        target.searchParams.set("frames", String(parsedFrames));
      }
    }
  }
  return target;
}

async function openRemakePage(args) {
  const server = state.server;
  if (!server) throw new Error("No server is running; call serve_build first");
  const game = args.game ?? server.game ?? undefined;
  if (server.target === "studio" && !game) throw new Error("game is required for the Studio server");
  if (args.game !== undefined) assertIdentifier(args.game, "game");
  const frames = args.frames ?? 3;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_HEADLESS_FRAMES) {
    throw new Error(`frames must be an integer in 1..${MAX_HEADLESS_FRAMES}`);
  }
  const target = buildOpenUrl({
    server,
    game,
    mode: args.mode,
    demo: args.demo,
    headless: args.headless,
    frames,
    audio: args.audio,
    url: args.url,
  });
  const headlessEffective = target.searchParams.get("headless") === "1";
  const session = await newPageSession();
  await session.page.goto(target.href, { waitUntil: "load" });
  await waitForRemakeDebug(session.page);
  await waitForRemakeReady(session.page);
  if (!headlessEffective) await waitRendered(session.page);
  const debugState = await getRemakeDebugState(session.page);
  const canvas = await getCanvasDigest(session.page);
  const report = session.snapshotReport();
  return {
    game: game ?? null,
    url: `${target.pathname}${target.search}`,
    mode: debugState.mode,
    phase: debugState.phase,
    status: debugState.status,
    error: debugState.error,
    isHeadless: debugState.isHeadless,
    demoMode: debugState.demoMode,
    frame: debugState.snapshot?.frame ?? null,
    canvas,
    report: {
      consoleErrors: report.consoleErrors,
      pageErrors: report.pageErrors,
      unhandledRejections: report.unhandledRejections,
      securityPolicyViolations: report.securityPolicyViolations,
      failedRequests: report.failedRequests,
    },
  };
}

async function loadNativeReference({ game, frames, audio }) {
  const { gameDir } = await resolveGameDir(game);
  const packCandidates = [
    path.join(gameDir, "remake", "pack.json"),
    path.join(gameDir, "remake", "base", "base.json"),
  ];
  let pack = null;
  let packPath = null;
  for (const candidate of packCandidates) {
    try {
      const real = await realpathInside(gameDir, candidate, "pack.json");
      pack = JSON.parse(await fs.promises.readFile(real, "utf-8"));
      packPath = real;
      break;
    } catch {
      // пробуем следующий кандидат
    }
  }
  if (!pack) throw new Error(`No assembled pack.json/base.json found for game '${game}'`);
  const scenes = Array.isArray(pack.scenes) ? pack.scenes : [];
  const nativeScene = scenes.find((scene) => scene && scene.kind === "native" && scene.native);
  if (!nativeScene) throw new Error(`Pack for game '${game}' has no native scene`);
  const native = nativeScene.native;

  const coreDir = path.join(gameDir, "core");
  const realCoreDir = await realpathInside(gameDir, coreDir, "core directory");
  const exactPath = await realpathInside(realCoreDir, path.join(realCoreDir, "exact-core.json"), "exact-core.json");
  const exact = JSON.parse(await fs.promises.readFile(exactPath, "utf-8"));
  const readCoreFile = async (ref, label) => {
    if (!ref || typeof ref.file !== "string") throw new Error(`exact-core.json missing ${label}`);
    if (path.isAbsolute(ref.file) || ref.file.split(/[\\/]/).some((part) => part === ".." || part === "")) {
      throw new Error(`unsafe ${label} path in exact-core.json`);
    }
    const abs = path.resolve(realCoreDir, ...ref.file.split("/"));
    if (!isInside(realCoreDir, abs)) throw new Error(`${label} escapes core directory`);
    const real = await realpathInside(realCoreDir, abs, label);
    return new Uint8Array(await fs.promises.readFile(real));
  };
  if (!exact.files || !exact.files.wasm) throw new Error("exact-core.json missing wasm file ref");
  if (!exact.files.romImage) {
    throw new Error("exact-core.json has no romImage; browser headless scene is unavailable");
  }
  const wasm = await readCoreFile(exact.files.wasm, "wasm");
  const rom = await readCoreFile(exact.files.romImage, "romImage");

  const runtimeEntry = path.join(REPO_ROOT, "packages", "runtime", "dist", "index.js");
  if (!fs.existsSync(runtimeEntry)) throw new Error("Runtime dist is missing; run 'npm run build' first");
  const runtime = await import(pathToFileURL(runtimeEntry).href);
  let paletteOverride;
  try {
    const bindingsEntry = path.join(REPO_ROOT, "packages", "runtime", "dist", "remake", "presentation-bindings.js");
    const { createPresentationBindings } = await import(pathToFileURL(bindingsEntry).href);
    const presentation = createPresentationBindings(Array.isArray(pack.bindings) ? pack.bindings : []);
    paletteOverride = presentation.resolveVdpPaletteLines(pack);
  } catch {
    paletteOverride = undefined;
  }

  const options = {
    rom,
    wasm,
    frames,
    region: native.region ?? "ntsc",
    controller: native.controller ?? "3-button",
    exceptionMode: native.exceptionMode ?? "halt",
    ...(typeof native.entryAddress === "number" && Number.isInteger(native.entryAddress) && native.entryAddress >= 0
      ? { entryPoint: native.entryAddress }
      : {}),
    ...(typeof native.maxFrames === "number" && Number.isInteger(native.maxFrames) && native.maxFrames > 0
      ? { maxFrames: native.maxFrames }
      : {}),
    ...(paletteOverride !== undefined ? { paletteOverride } : {}),
    digest: "none",
    captureAudio: audio === true && native.captureAudio !== false,
  };
  return {
    result: runtime.runNativeHeadless(options),
    packPath: path.relative(workspaceRoot(), packPath).split(path.sep).join("/"),
  };
}

const studioIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "invalid identifier");

const studioEditSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("palette-color"),
    paletteId: z.string().min(1).max(128),
    line: z.number().int().min(0).max(15),
    index: z.number().int().min(0).max(15),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }),
  z.object({
    type: z.literal("sprite-properties"),
    spriteId: z.string().min(1).max(128),
    properties: z.object({
      paletteId: z.string().min(1).max(128).nullable().optional(),
      width: z.number().int().min(1).max(8192).optional(),
      height: z.number().int().min(1).max(8192).optional(),
      animations: z.array(z.string().min(1).max(128)).max(128).optional(),
    }),
  }),
  z.object({
    type: z.literal("sprite-frame"),
    spriteId: z.string().min(1).max(128),
    frameId: z.string().min(1).max(128),
    x: z.number().int().min(0).max(8192),
    y: z.number().int().min(0).max(8192),
    width: z.number().int().min(1).max(1024),
    height: z.number().int().min(1).max(1024),
    originX: z.number().int().min(-4096).max(4096),
    originY: z.number().int().min(-4096).max(4096),
  }),
  z.object({
    type: z.literal("sprite-animation-duration"),
    spriteId: z.string().min(1).max(128),
    animation: z.string().min(1).max(128),
    frameIndex: z.number().int().min(0).max(1024),
    durationMs: z.number().positive().max(600000),
  }),
  z.object({
    type: z.literal("level-cell"),
    levelId: z.string().min(1).max(128),
    layerIndex: z.number().int().min(0).max(31),
    x: z.number().int().min(0).max(511),
    y: z.number().int().min(0).max(511),
    word: z.number().int().min(0).max(0xffff),
  }),
  z.object({
    type: z.literal("level-tile-pixel"),
    levelId: z.string().min(1).max(128),
    tileIndex: z.number().int().min(0).max(4095),
    x: z.number().int().min(0).max(63),
    y: z.number().int().min(0).max(63),
    colorIndex: z.number().int().min(0).max(15),
  }),
  z.object({
    type: z.literal("level-palette-color"),
    levelId: z.string().min(1).max(128),
    line: z.number().int().min(0).max(3),
    index: z.number().int().min(0).max(15),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }),
  z.object({
    type: z.literal("level-spawn"),
    levelId: z.string().min(1).max(128),
    x: z.number().int().min(-4096).max(8192),
    y: z.number().int().min(-4096).max(8192),
  }),
  z.object({
    type: z.literal("track-title"),
    trackId: z.string().min(1).max(128),
    title: z.string().min(1).max(160).nullable(),
  }),
  z.object({
    type: z.literal("track-loop"),
    trackId: z.string().min(1).max(128),
    loop: z.boolean().nullable(),
  }),
  z.object({
    type: z.literal("track-duration"),
    trackId: z.string().min(1).max(128),
    durationSeconds: z.number().nonnegative().max(86400).nullable(),
  }),
  z.object({
    type: z.literal("text-value"),
    textId: z.string().min(1).max(128),
    text: z.string().max(2048),
  }),
  z.object({
    type: z.literal("binding-set"),
    bindingId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
    kind: z.literal("sound"),
    targetId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
    sourceId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
    description: z.string().min(1).max(512).optional(),
  }),
  z.object({
    type: z.literal("binding-remove"),
    bindingId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
  }),
  z.object({
    type: z.literal("logic-mission-variable"),
    missionId: studioIdentifierSchema,
    name: studioIdentifierSchema,
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-objective-amount"),
    missionId: studioIdentifierSchema,
    objectiveId: studioIdentifierSchema,
    amount: z.number().finite().min(0).max(1_000_000_000),
  }),
  z.object({
    type: z.literal("logic-condition-number"),
    missionId: studioIdentifierSchema,
    outcome: z.enum(["victory", "defeat"]),
    conditionKind: z.enum([
      "entityDefeated",
      "entityAlive",
      "entityInZone",
      "resourceAtLeast",
      "resourceCollected",
      "entitiesBuilt",
      "timeElapsed",
      "variable",
    ]),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  }),
  z.object({
    type: z.literal("logic-resource"),
    resourceId: studioIdentifierSchema,
    field: z.enum(["initial", "max"]),
    value: z.number().int().min(0).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-type-stat"),
    kind: z.enum(["unit", "building"]),
    typeId: studioIdentifierSchema,
    field: z.enum([
      "hp",
      "speed",
      "attackRange",
      "buildTimeMs",
      "damage",
      "armor",
      "reloadTicks",
      "cost",
      "incomePerSecond",
      "storage",
    ]),
    resource: studioIdentifierSchema.optional(),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-script-value"),
    missionId: studioIdentifierSchema,
    scriptId: studioIdentifierSchema,
    actionIndex: z.number().int().min(0).max(15),
    field: z.enum(["value", "amount", "text", "atMs", "everyMs", "maxRuns"]),
    value: z.union([
      z.number().finite().min(-1_000_000_000).max(1_000_000_000),
      z.string().min(1).max(256),
    ]),
  }),
  z.object({
    type: z.literal("logic-override-set"),
    targetId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
    name: studioIdentifierSchema.optional(),
    address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/).optional(),
    code: z.string().min(1).max(20_000),
    signature: z.string().min(1).max(256).optional(),
    description: z.string().min(1).max(512).optional(),
  }),
  z.object({
    type: z.literal("logic-override-remove"),
    targetId: z.string().min(3).max(192).regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/),
  }),
]);

const server = new McpServer(
  { name: "ai-gen-reverser-browser-verify", version: "0.1.0" },
  {
    instructions:
      "Dev-only MCP verification for the assembled browser remake. Calls only localhost servers started by this process and reads/writes only inside workspace/. Results are not a gate.",
  },
);

server.registerTool(
  "serve_build",
  {
    title: "Serve assembled remake build",
    description:
      "Start an ephemeral 127.0.0.1 server for workspace/extracted/<game>/remake/web (target=remake-web), Studio with publish for a game (target=studio), the fixed dist/web shell (target=dist-web), or a directory inside workspace/extracted (path). Closes any previous server/page.",
    inputSchema: {
      target: z.enum(["remake-web", "studio", "dist-web"]).optional(),
      game: z.string().optional(),
      path: z.string().optional(),
    },
  },
  safeHandler(async (args) => {
    await closeSession();
    await closeServer();
    if (args.game !== undefined) assertIdentifier(args.game, "game");
    const target = args.target ?? "remake-web";
    if (args.path !== undefined) {
      if (target === "dist-web" || target === "studio") {
        throw new Error("path override is only supported for static target remake-web");
      }
      if (typeof args.path !== "string" || args.path.trim().length === 0) {
        throw new Error("path must be a non-empty relative path inside workspace/extracted");
      }
      if (path.isAbsolute(args.path) || args.path.includes("\0")) {
        throw new Error("path must be relative and inside workspace/extracted");
      }
      const ws = workspaceRoot();
      const realWs = await fs.promises.realpath(ws).catch(() => {
        throw new Error("workspace root not found");
      });
      const extractedRoot = path.join(realWs, "extracted");
      const realExtracted = await realpathInside(realWs, extractedRoot, "workspace/extracted");
      const candidate = path.resolve(realWs, args.path);
      if (!isInside(realExtracted, candidate)) {
        throw new Error("path must be inside workspace/extracted");
      }
      const realPath = await realpathInside(realExtracted, candidate, "static build directory");
      const stat = await fs.promises.stat(realPath);
      if (!stat.isDirectory()) throw new Error("path must be a directory");
      if (!fs.existsSync(path.join(realPath, "index.html"))) {
        throw new Error("static build directory must contain index.html");
      }
      const handle = await startStaticServer({ rootDir: realPath });
      state.server = { target: "remake-web", game: args.game ?? null, handle, baseUrl: handle.url };
      return {
        target: state.server.target,
        game: state.server.game,
        host: handle.host,
        port: handle.port,
        baseUrl: handle.url,
        root: path.relative(realWs, realPath).split(path.sep).join("/"),
        hasPublish: false,
      };
    }
    if (target === "dist-web") {
      const rootDir = path.join(REPO_ROOT, "dist", "web");
      if (!fs.existsSync(path.join(rootDir, "index.html"))) {
        throw new Error("dist/web is missing; run 'npm run build:web' first");
      }
      const handle = await startStaticServer({ rootDir });
      state.server = { target: "dist-web", game: args.game ?? null, handle, baseUrl: handle.url };
      return {
        target: "dist-web",
        game: state.server.game,
        host: handle.host,
        port: handle.port,
        baseUrl: handle.url,
        root: "dist/web",
        hasPublish: false,
      };
    }
    if (args.game === undefined) throw new Error("game is required for target remake-web/studio");
    const { ws, extractedRoot, gameDir } = await resolveGameDir(args.game);
    if (target === "studio") {
      const handle = await startStudioServer({
        workspaceRoot: ws,
        extractedRoot,
        publishService: true,
      });
      state.server = { target: "studio", game: args.game, handle, baseUrl: handle.url };
      return {
        target: "studio",
        game: args.game,
        host: handle.host,
        port: handle.port,
        baseUrl: handle.url,
        hasPublish: true,
        studioUrl: `${handle.url}/studio/${encodeURIComponent(args.game)}/`,
      };
    }
    const webRoot = path.join(gameDir, "remake", "web");
    const realWebRoot = await realpathInside(gameDir, webRoot, "remake/web build directory");
    const stat = await fs.promises.stat(realWebRoot);
    if (!stat.isDirectory()) throw new Error("remake/web is not a directory");
    if (!fs.existsSync(path.join(realWebRoot, "index.html"))) {
      throw new Error("workspace/extracted/<game>/remake/web/index.html is missing; build/publish first");
    }
    const handle = await startStaticServer({ rootDir: realWebRoot });
    state.server = { target: "remake-web", game: args.game, handle, baseUrl: handle.url };
    return {
      target: "remake-web",
      game: args.game,
      host: handle.host,
      port: handle.port,
      baseUrl: handle.url,
      root: path.relative(ws, realWebRoot).split(path.sep).join("/"),
      hasPublish: false,
    };
  }),
);

server.registerTool(
  "close",
  {
    title: "Close verification resources",
    description: "Close the browser page, browser, and/or localhost server started by this MCP server (default: all).",
    inputSchema: {
      target: z.enum(["all", "page", "browser", "server"]).optional(),
    },
  },
  safeHandler(async (args) => {
    const target = args.target ?? "all";
    const closed = { page: false, browser: false, server: false };
    // Любой вариант закрытия ресурсов сначала закрывает страницу (она привязана к серверу/браузеру).
    closed.page = await closeSession();
    if (target === "all" || target === "browser") {
      if (state.browser) {
        const browser = state.browser;
        state.browser = null;
        await browser.close().catch(() => {});
        closed.browser = true;
      }
    }
    if (target === "all" || target === "server") {
      closed.server = await closeServer();
    }
    return { closed };
  }),
);

server.registerTool(
  "open",
  {
    title: "Open remake page",
    description:
      "Navigate headless Chromium to the served remake build: optional ?mode=fidelity, ?demo=1, ?headless=1&frames=N. Only the MCP-owned localhost server is allowed; foreign URLs are refused.",
    inputSchema: {
      game: z.string().optional(),
      mode: z.enum(["remake", "fidelity"]).optional(),
      demo: z.boolean().optional(),
      headless: z.boolean().optional(),
      frames: z.number().int().min(1).max(MAX_HEADLESS_FRAMES).optional(),
      audio: z.boolean().optional(),
      url: z.string().optional(),
    },
  },
  safeHandler(async (args) => openRemakePage(args)),
);

server.registerTool(
  "report",
  {
    title: "Read browser runtime report",
    description:
      "Return __remakeDebug state (headless report, native state, mode, audio state, snapshot, status), console/page/CSP errors, Canvas digest and whether the page is clean.",
    inputSchema: {},
  },
  safeHandler(async () => {
    if (!state.session) throw new Error("No open page; call open first");
    const debugState = await getRemakeDebugState(state.session.page);
    const report = state.session.snapshotReport();
    const canvas = await getCanvasDigest(state.session.page);
    const clean =
      report.consoleErrors.length === 0 &&
      report.pageErrors.length === 0 &&
      report.unhandledRejections.length === 0 &&
      report.securityPolicyViolations.length === 0 &&
      report.failedRequests.length === 0;
    return {
      clean,
      server: state.server
        ? { target: state.server.target, game: state.server.game, baseUrl: state.server.baseUrl }
        : null,
      state: debugState,
      report,
      canvas,
    };
  }),
);

server.registerTool(
  "frame_digest",
  {
    title: "Cross-check browser headless frame digest",
    description:
      "Open ?headless=1&frames=N in headless Chromium, run runNativeHeadless independently in Node on workspace/extracted/<game>/core, and compare digests/counters.",
    inputSchema: {
      game: z.string().optional(),
      frames: z.number().int().min(1).max(MAX_HEADLESS_FRAMES).optional(),
      audio: z.boolean().optional(),
    },
  },
  safeHandler(async (args) => {
    const activeServer = state.server;
    if (!activeServer) throw new Error("No server is running; call serve_build first");
    if (args.game !== undefined && activeServer.game && args.game !== activeServer.game) {
      throw new Error(`Server serves game '${activeServer.game}', not '${args.game}'`);
    }
    const game = args.game ?? activeServer.game;
    if (!game) throw new Error("game is required for frame_digest");
    assertIdentifier(game, "game");
    const frames = args.frames ?? 3;
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_HEADLESS_FRAMES) {
      throw new Error(`frames must be an integer in 1..${MAX_HEADLESS_FRAMES}`);
    }
    const target = buildOpenUrl({
      server: activeServer,
      game,
      headless: true,
      frames,
      audio: args.audio === true,
    });
    const session = await newPageSession();
    await session.page.goto(target.href, { waitUntil: "load" });
    await waitForRemakeDebug(session.page);
    await waitForRemakeReady(session.page);
    const debugState = await getRemakeDebugState(session.page);
    const browserReport = debugState.headlessReport;
    if (!browserReport || typeof browserReport !== "object" || browserReport.error !== undefined) {
      return {
        match: false,
        game,
        frames,
        error: browserReport?.error ?? "browser headless report is missing",
        report: session.snapshotReport(),
      };
    }
    const reference = await loadNativeReference({ game, frames, audio: args.audio === true });
    const nodeReport = reference.result;
    const fields = ["framesRun", "steps", "cycles", "halted", "stopReason", "interrupts", "exceptions", "final"];
    if (args.audio === true) fields.push("audio");
    const mismatches = [];
    for (const field of fields) {
      const left = browserReport[field];
      const right = nodeReport[field];
      if (JSON.stringify(left) !== JSON.stringify(right)) {
        mismatches.push({ field, browser: left ?? null, node: right ?? null });
      }
    }
    const report = session.snapshotReport();
    const clean =
      report.consoleErrors.length === 0 &&
      report.pageErrors.length === 0 &&
      report.unhandledRejections.length === 0 &&
      report.securityPolicyViolations.length === 0 &&
      report.failedRequests.length === 0;
    return {
      match: mismatches.length === 0,
      clean,
      game,
      frames,
      packPath: reference.packPath,
      mismatches,
      browser: Object.fromEntries(fields.map((field) => [field, browserReport[field] ?? null])),
      node: Object.fromEntries(fields.map((field) => [field, nodeReport[field] ?? null])),
      report: {
        consoleErrors: report.consoleErrors,
        pageErrors: report.pageErrors,
        unhandledRejections: report.unhandledRejections,
        securityPolicyViolations: report.securityPolicyViolations,
        failedRequests: report.failedRequests,
      },
    };
  }),
);

server.registerTool(
  "screenshot",
  {
    title: "Screenshot Canvas element",
    description:
      "Take a PNG screenshot of #screen (or another selector) and save it inside workspace/ at the given relative path (default workspace/extracted/mcp-screenshots/).",
    inputSchema: {
      path: z.string().optional(),
      selector: z.string().optional(),
    },
  },
  safeHandler(async (args) => {
    if (!state.session) throw new Error("No open page; call open first");
    const selector = args.selector ?? "#screen";
    if (typeof selector !== "string" || selector.length === 0 || selector.length > 256) {
      throw new Error("selector must be a non-empty string up to 256 chars");
    }
    const relativePath =
      args.path ?? `extracted/mcp-screenshots/screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
    const { target, relative } = await resolveWorkspaceOutputPath(relativePath);
    const buffer = await takeElementScreenshot(state.session.page, selector);
    if (buffer.length > MAX_SCREENSHOT_BYTES) throw new Error("screenshot is too large");
    const { width, height } = pngDimensions(buffer);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    // Повторная проверка после mkdir: каталог не должен оказаться symlink-побегом.
    const realParent = await fs.promises.realpath(path.dirname(target));
    const realWs = await fs.promises.realpath(workspaceRoot());
    if (!isInside(realWs, realParent)) throw new Error("screenshot path escapes workspace via symlink");
    await fs.promises.writeFile(target, buffer);
    return { path: relative, selector, bytes: buffer.length, width, height, sha256: sha256(buffer) };
  }),
);

const BUTTON_KEY = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  a: "z",
  b: "x",
  c: "c",
  start: "Enter",
  x: "v",
  y: "b",
  z: "n",
  mode: "m",
};

const GAMEPAD_INDEX = {
  a: 0,
  b: 1,
  c: 2,
  x: 4,
  y: 5,
  z: 6,
  mode: 7,
  start: 9,
  up: 12,
  down: 13,
  left: 14,
  right: 15,
};

server.registerTool(
  "input",
  {
    title: "Hold input for N frames",
    description:
      "Hold logical buttons (keyboard events or a virtual standard gamepad) for N fixed game frames, then release and return snapshot/status.",
    inputSchema: {
      buttons: z.array(z.enum(SAFE_BUTTONS)).min(1).max(12),
      frames: z.number().int().min(1).max(600).optional(),
      source: z.enum(["keyboard", "gamepad"]).optional(),
    },
  },
  safeHandler(async (args) => {
    if (!state.session) throw new Error("No open page; call open first");
    const page = state.session.page;
    const frames = args.frames ?? 10;
    const source = args.source ?? "keyboard";
    const buttons = args.buttons;
    const startSteps = await page.evaluate(() =>
      typeof window.__remakeDebug?.getFixedSteps === "function" ? window.__remakeDebug.getFixedSteps() : 0,
    );
    const restore = [];
    let heldState;
    let heldSteps;
    try {
      if (source === "keyboard") {
        for (const button of buttons) {
          const key = BUTTON_KEY[button];
          await page.keyboard.down(key);
          restore.push(() => page.keyboard.up(key).catch(() => {}));
        }
      } else {
        const indices = buttons.map((button) => GAMEPAD_INDEX[button]).filter((value) => value !== undefined);
        await page.evaluate((pressedIndices) => {
          const pressed = new Set(pressedIndices);
          const buttons = Array.from({ length: 17 }, (_, index) => ({
            pressed: pressed.has(index),
            touched: false,
            value: pressed.has(index) ? 1 : 0,
          }));
          const mock = {
            connected: true,
            id: "MCP Virtual Gamepad",
            index: 0,
            mapping: "standard",
            timestamp: performance.now(),
            axes: [0, 0, 0, 0],
            buttons,
          };
          const descriptor = Object.getOwnPropertyDescriptor(navigator, "getGamepads");
          window.__mcpOriginalGetGamepadsDescriptor = descriptor;
          Object.defineProperty(navigator, "getGamepads", {
            configurable: true,
            value: () => [mock],
          });
        }, indices);
        restore.push(async () => {
          await page
            .evaluate(() => {
              const descriptor = window.__mcpOriginalGetGamepadsDescriptor;
              if (descriptor) Object.defineProperty(navigator, "getGamepads", descriptor);
              else delete navigator.getGamepads;
              delete window.__mcpOriginalGetGamepadsDescriptor;
            })
            .catch(() => {});
        });
      }
      await page.waitForFunction(
        ({ base, need }) => {
          const debug = window.__remakeDebug;
          if (!debug || typeof debug.getFixedSteps !== "function") return false;
          return debug.getFixedSteps() >= base + need;
        },
        { base: startSteps, need: frames },
        { timeout: 15000 },
      );
      // Снимок/статус снимаем, пока кнопки ещё удерживаются (status содержит Input: ...).
      heldState = await getRemakeDebugState(page);
      heldSteps = await page.evaluate(() => window.__remakeDebug.getFixedSteps());
    } finally {
      for (const fn of restore.reverse()) await fn();
    }
    if (!heldState) throw new Error("input was not captured");
    return {
      source,
      buttons,
      framesRequested: frames,
      fixedStepsBefore: startSteps,
      fixedStepsAfter: heldSteps,
      mode: heldState.mode,
      phase: heldState.phase,
      status: heldState.status,
      snapshot: heldState.snapshot,
    };
  }),
);

async function samplePixels(page, probes) {
  if (!probes || probes.length === 0) return [];
  return page.evaluate((points) => {
    const canvas = document.getElementById("screen");
    if (!canvas) return points.map(() => null);
    const context = canvas.getContext("2d");
    if (!context) return points.map(() => null);
    return points.map((point) => {
      try {
        return Array.from(context.getImageData(point.x, point.y, 1, 1).data);
      } catch {
        return null;
      }
    });
  }, probes);
}

async function waitRendered(page) {
  await page.waitForFunction(
    () => {
      const debug = window.__remakeDebug;
      if (!debug) return false;
      const mode = typeof debug.getMode === "function" ? debug.getMode() : "remake";
      if (mode === "fidelity") {
        const native = typeof debug.getNativeState === "function" ? debug.getNativeState() : null;
        return Boolean(native && (native.frame >= 2 || native.halted || native.error));
      }
      const snapshot = typeof debug.getSnapshot === "function" ? debug.getSnapshot() : null;
      return Boolean(snapshot && snapshot.frame >= 2);
    },
    undefined,
    { timeout: 15000 },
  );
}

async function studioPost(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!response.ok) {
    const detail = json && typeof json.error === "string" ? json.error : text.slice(0, 300);
    throw new Error(`POST ${pathname} failed with HTTP ${response.status}: ${detail}`);
  }
  return json;
}

server.registerTool(
  "publish",
  {
    title: "Edit, publish, reload and verify",
    description:
      "Through the running Studio server: capture Canvas digest/probes, POST /studio/<game>/api/edit, POST /studio/<game>/api/publish, reload /remake/<game>/ and verify the change (probes or digest).",
    inputSchema: {
      game: z.string().regex(IDENTIFIER, "invalid game identifier"),
      edit: studioEditSchema,
      mode: z.enum(["remake-project", "own-rom-build"]).optional(),
      probePixels: z
        .array(z.object({ x: z.number().int().min(0).max(1023), y: z.number().int().min(0).max(1023) }))
        .max(32)
        .optional(),
    },
  },
  safeHandler(async (args) => {
    const activeServer = state.server;
    if (!activeServer || activeServer.target !== "studio") {
      throw new Error("publish requires a running Studio server (serve_build with target=studio)");
    }
    if (activeServer.game !== args.game) {
      throw new Error(`Studio server serves game '${activeServer.game}', not '${args.game}'`);
    }
    const baseUrl = activeServer.baseUrl;
    const game = args.game;
    const probes = args.probePixels ?? [];
    const appPathname = `/remake/${encodeURIComponent(game)}/`;

    const session = await newPageSession();
    const page = session.page;
    await page.goto(`${baseUrl}${appPathname}`, { waitUntil: "load" });
    await waitForRemakeDebug(page);
    await waitForRemakeReady(page);
    await waitRendered(page);
    const beforeDigest = await getCanvasDigest(page);
    const beforePixels = await samplePixels(page, probes);

    const revisionResponse = await fetch(`${baseUrl}/studio/${encodeURIComponent(game)}/api/revision`);
    if (!revisionResponse.ok) {
      throw new Error(`GET studio revision failed with HTTP ${revisionResponse.status}`);
    }
    const revisionBefore = await revisionResponse.json();

    const editResult = await studioPost(baseUrl, `/studio/${encodeURIComponent(game)}/api/edit`, {
      edit: args.edit,
    });
    const publishResult = await studioPost(
      baseUrl,
      `/studio/${encodeURIComponent(game)}/api/publish`,
      args.mode ? { mode: args.mode } : {},
    );
    if (!publishResult || publishResult.ok !== true || publishResult.published !== true) {
      throw new Error("Studio publish response did not confirm publication");
    }

    const reloadUrl = `${baseUrl}${appPathname}?mcpReload=${Date.now()}`;
    await page.goto(reloadUrl, { waitUntil: "load" });
    await waitForRemakeDebug(page);
    await waitForRemakeReady(page);
    await waitRendered(page);
    const afterDigest = await getCanvasDigest(page);
    const afterPixels = await samplePixels(page, probes);
    const probeResults = probes.map((point, index) => {
      const before = beforePixels[index] ?? null;
      const after = afterPixels[index] ?? null;
      return { ...point, before, after, changed: JSON.stringify(before) !== JSON.stringify(after) };
    });
    const digestChanged =
      Boolean(beforeDigest.found) &&
      Boolean(afterDigest.found) &&
      beforeDigest.fnv1a64 !== afterDigest.fnv1a64;
    const verified = probes.length > 0 ? probeResults.some((probe) => probe.changed) : digestChanged;
    const report = session.snapshotReport();
    const clean =
      report.consoleErrors.length === 0 &&
      report.pageErrors.length === 0 &&
      report.unhandledRejections.length === 0 &&
      report.securityPolicyViolations.length === 0 &&
      report.failedRequests.length === 0;
    const debugState = await getRemakeDebugState(page);
    return {
      ok: true,
      verified,
      game,
      revisionBefore: revisionBefore.revision ?? null,
      revisionAfter: publishResult.revision ?? editResult.revision ?? null,
      edit: {
        layerId: editResult.layerId ?? null,
        changeId: editResult.changeId ?? null,
        createdProject: editResult.createdProject ?? null,
        createdLayer: editResult.createdLayer ?? null,
      },
      publish: {
        outputUrl: publishResult.output?.url ?? null,
        legal: publishResult.output?.legal ?? publishResult.manifest?.legal ?? null,
        projectContentHash: publishResult.projectContentHash ?? null,
        warnings: publishResult.warnings ?? [],
      },
      before: { canvas: beforeDigest, pixels: beforePixels },
      after: { canvas: afterDigest, pixels: afterPixels },
      probes: probeResults,
      digestChanged,
      page: {
        clean,
        mode: debugState.mode,
        phase: debugState.phase,
        error: debugState.error,
        report: {
          consoleErrors: report.consoleErrors,
          pageErrors: report.pageErrors,
          unhandledRejections: report.unhandledRejections,
          securityPolicyViolations: report.securityPolicyViolations,
          failedRequests: report.failedRequests,
        },
      },
    };
  }),
);

// Экспорт для юнит-проверок (без запуска транспорта при импорте).
export const MCP_TOOL_NAMES = ["serve_build", "close", "open", "report", "frame_digest", "screenshot", "input", "publish"];
export const MCP_SERVER = server;

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`mcp-browser failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
