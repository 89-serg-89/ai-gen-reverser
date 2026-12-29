// Этап 15.0b: dev-only MCP-сервер верификации продукта в браузере (`scripts/mcp-browser.mjs`).
// Проверяет список тулов/схемы/отказы на чужие URL и пути, а при наличии браузера —
// семантические инструменты поверх __remakeDebug на синтетической фикстуре.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { detectBrowser } from "../scripts/browser-harness.mjs";
import {
  setupSyntheticWorkspace,
  type SyntheticWorkspace,
} from "./helpers/synthetic-remake-workspace.js";

const repoRoot = process.cwd();
const browserInfo = detectBrowser();
const scriptPath = path.join(repoRoot, "scripts", "mcp-browser.mjs");

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

interface McpHandle {
  client: Client;
  transport: StdioClientTransport;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

async function startMcpServer(workspaceRoot: string): Promise<McpHandle> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.WORKSPACE_PATH = workspaceRoot;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [scriptPath],
    cwd: repoRoot,
    env,
  });
  const client = new Client({ name: "mcp-verify-test", version: "0.1.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    call(name, args = {}) {
      return client.callTool({ name, arguments: args }) as Promise<ToolResult>;
    },
    async close() {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

function parsePayload<T = Record<string, any>>(result: ToolResult): T {
  const text = result.content?.find((entry) => entry.type === "text")?.text;
  if (!text) throw new Error("tool result has no text content");
  return JSON.parse(text) as T;
}

function expectToolError(result: ToolResult, pattern?: RegExp): void {
  expect(result.isError, JSON.stringify(result)).toBe(true);
  const text = result.content?.map((entry) => entry.text ?? "").join("\n") ?? "";
  expect(text.length).toBeGreaterThan(0);
  if (pattern) expect(text).toMatch(pattern);
}

const EXPECTED_TOOLS = [
  "close",
  "frame_digest",
  "input",
  "open",
  "publish",
  "report",
  "screenshot",
  "serve_build",
];

describe("15.0b: MCP-сервер верификации — тулы, схемы и отказы (без браузера)", () => {
  let mcp: McpHandle;
  let workspace: SyntheticWorkspace;

  beforeAll(async () => {
    workspace = await setupSyntheticWorkspace("dune", { withNative: false });
    mcp = await startMcpServer(workspace.ws.root);
    const served = await mcp.call("serve_build", { target: "studio", game: "dune" });
    expect(served.isError, JSON.stringify(served)).toBeFalsy();
  }, 180000);

  afterAll(async () => {
    await mcp?.call("close", { target: "all" }).catch(() => {});
    await mcp?.close();
    workspace?.ws.cleanup();
  });

  it("объявляет 8 семантических тулов с ожидаемыми input-схемами", async () => {
    const listed = (await mcp.client.listTools()) as {
      tools: Array<{ name: string; description?: string; inputSchema?: Record<string, any> }>;
    };
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual(EXPECTED_TOOLS);
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    for (const tool of listed.tools) {
      expect(tool.description, `${tool.name} без описания`).toBeTruthy();
      expect(tool.inputSchema?.type, `${tool.name} inputSchema`).toBe("object");
    }
    expect(Object.keys(byName.get("serve_build")!.inputSchema?.properties ?? {}).sort()).toEqual(
      ["game", "path", "target"],
    );
    expect(Object.keys(byName.get("open")!.inputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["mode", "demo", "headless", "frames", "url"]),
    );
    expect(Object.keys(byName.get("input")!.inputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["buttons", "frames", "source"]),
    );
    expect(Object.keys(byName.get("publish")!.inputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["game", "edit", "mode", "probePixels"]),
    );
    expect(Object.keys(byName.get("screenshot")!.inputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["path", "selector"]),
    );
    expect(Object.keys(byName.get("frame_digest")!.inputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["game", "frames"]),
    );
  });

  it("отклоняет чужие URL, выход за workspace и path traversal", async () => {
    expectToolError(
      await mcp.call("open", { url: "https://example.com/remake/dune/" }),
      /foreign URL|localhost/i,
    );
    expectToolError(
      await mcp.call("open", { game: "dune", url: "http://127.0.0.1:1/remake/dune/" }),
      /foreign URL|localhost/i,
    );
    expectToolError(
      await mcp.call("open", { game: "dune", url: "http://127.0.0.1:1/studio/dune/" }),
      /foreign URL|localhost/i,
    );
    expectToolError(
      await mcp.call("serve_build", { target: "remake-web", path: "../outside" }),
      /inside workspace\/extracted|relative/i,
    );
    expectToolError(
      await mcp.call("serve_build", { target: "remake-web", path: "/etc" }),
      /relative|inside workspace/i,
    );
    expectToolError(
      await mcp.call("serve_build", { target: "remake-web", game: "../dune" }),
      /identifier|inside|directory/i,
    );
    expectToolError(
      await mcp.call("serve_build", { target: "studio", game: "dune/../../etc" }),
      /identifier|directory/i,
    );
    expectToolError(
      await mcp.call("publish", {
        game: "../dune",
        edit: {
          type: "palette-color",
          paletteId: "title",
          line: 0,
          index: 1,
          color: "#ff00ff",
        },
      }),
      /invalid|game/i,
    );
    // После отказов активный сервер и страница не подняты.
    expectToolError(await mcp.call("report"), /No open page|open/i);
    expectToolError(await mcp.call("screenshot", { path: "../escape.png" }), /open page/i);
  });
});

describe.skipIf(!browserInfo.available)("15.0b: MCP-сервер верификации — сценарии в браузере", () => {
  let mcp: McpHandle;
  let workspace: SyntheticWorkspace;

  beforeAll(async () => {
    workspace = await setupSyntheticWorkspace("dune", { withNative: true });
    await buildRemakeWeb({ workspaceRoot: workspace.ws.root, game: "dune" });
    mcp = await startMcpServer(workspace.ws.root);
    const served = await mcp.call("serve_build", { target: "studio", game: "dune" });
    expect(served.isError, JSON.stringify(served)).toBeFalsy();
    expect(parsePayload(served)).toMatchObject({ target: "studio", game: "dune", hasPublish: true });
  }, 240000);

  afterAll(async () => {
    await mcp?.call("close", { target: "all" }).catch(() => {});
    await mcp?.close();
    workspace?.ws.cleanup();
  });

  it("open/report/screenshot: fidelity-режим, чистый отчёт и PNG только внутри workspace", async () => {
    const opened = await mcp.call("open", { game: "dune", mode: "fidelity" });
    expect(opened.isError, JSON.stringify(opened)).toBeFalsy();
    const openPayload = parsePayload(opened);
    expect(openPayload.error).toBe("");
    expect(openPayload.mode).toBe("fidelity");
    expect(openPayload.canvas).toMatchObject({ found: true, width: 320, height: 224 });
    expect(openPayload.canvas.nonBlack).toBeGreaterThan(1000);

    const reported = await mcp.call("report");
    expect(reported.isError, JSON.stringify(reported)).toBeFalsy();
    const reportPayload = parsePayload(reported);
    expect(reportPayload.clean).toBe(true);
    expect(reportPayload.state.mode).toBe("fidelity");
    expect(reportPayload.state.nativeState).toMatchObject({ halted: false });
    expect(reportPayload.state).toHaveProperty("audioState");
    expect(reportPayload.state.status).toContain("Mode: fidelity");
    expect(reportPayload.report.consoleErrors).toEqual([]);
    expect(reportPayload.report.securityPolicyViolations).toEqual([]);

    // Чужой URL отклоняется и при активном сервере.
    expectToolError(
      await mcp.call("open", { game: "dune", url: "https://example.com/" }),
      /foreign URL/i,
    );

    const shot = await mcp.call("screenshot", {
      path: "extracted/mcp-verify/shot.png",
    });
    expect(shot.isError, JSON.stringify(shot)).toBeFalsy();
    const shotPayload = parsePayload(shot);
    expect(shotPayload.path).toBe("extracted/mcp-verify/shot.png");
    expect(shotPayload.bytes).toBeGreaterThan(0);
    expect(shotPayload.width).toBeGreaterThanOrEqual(320);
    expect(shotPayload.height).toBeGreaterThanOrEqual(224);
    const saved = path.join(workspace.ws.root, "extracted", "mcp-verify", "shot.png");
    expect(fs.existsSync(saved)).toBe(true);
    expect(fs.statSync(saved).size).toBe(shotPayload.bytes);

    // Выход за workspace / абсолютный путь / не-png отклоняются.
    expectToolError(
      await mcp.call("screenshot", { path: "../escape.png" }),
      /inside workspace|escapes/i,
    );
    expectToolError(
      await mcp.call("screenshot", { path: path.join(workspace.ws.root, "abs.png") }),
      /relative|inside workspace/i,
    );
    expectToolError(
      await mcp.call("screenshot", { path: "extracted/mcp-verify/shot.txt" }),
      /\.png/i,
    );
  }, 90000);

  it("frame_digest: браузерный ?headless=1 совпадает с независимым runNativeHeadless в Node", async () => {
    const result = await mcp.call("frame_digest", { game: "dune", frames: 3 });
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    const payload = parsePayload(result);
    expect(payload.mismatches).toEqual([]);
    expect(payload.match).toBe(true);
    expect(payload.clean).toBe(true);
    expect(payload.browser.final).toEqual(payload.node.final);
    expect(payload.browser.framesRun).toBe(3);
    expect(payload.browser.final.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 90000);

  it("input: удержание клавиш и виртуального геймпада на N кадров", async () => {
    const opened = await mcp.call("open", { game: "dune", demo: true });
    expect(opened.isError, JSON.stringify(opened)).toBeFalsy();
    // Дожидаемся перехода демо-скрипта в уровень через report.
    let state: Record<string, any> | null = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      const reported = parsePayload(await mcp.call("report"));
      state = reported.state;
      if (state?.snapshot?.phase === "level") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(state?.snapshot?.phase).toBe("level");
    const playerId = state!.snapshot.playerId as string;
    const xBefore = (state!.snapshot.entities as Array<{ id: string; x: number }>).find(
      (entity) => entity.id === playerId,
    )!.x;

    const keyboard = await mcp.call("input", {
      source: "keyboard",
      buttons: ["right"],
      frames: 12,
    });
    expect(keyboard.isError, JSON.stringify(keyboard)).toBeFalsy();
    const keyboardPayload = parsePayload(keyboard);
    expect(keyboardPayload.fixedStepsAfter - keyboardPayload.fixedStepsBefore).toBeGreaterThanOrEqual(12);
    expect(String(keyboardPayload.status)).toContain("Input: right");
    const xAfterKeyboard = (keyboardPayload.snapshot.entities as Array<{ id: string; x: number }>).find(
      (entity) => entity.id === playerId,
    )!.x;
    expect(xAfterKeyboard).toBeGreaterThan(xBefore + 4);

    const gamepad = await mcp.call("input", {
      source: "gamepad",
      buttons: ["right"],
      frames: 12,
    });
    expect(gamepad.isError, JSON.stringify(gamepad)).toBeFalsy();
    const gamepadPayload = parsePayload(gamepad);
    expect(String(gamepadPayload.status)).toContain("Input: right");
    const xAfterGamepad = (gamepadPayload.snapshot.entities as Array<{ id: string; x: number }>).find(
      (entity) => entity.id === playerId,
    )!.x;
    expect(xAfterGamepad).toBeGreaterThan(xAfterKeyboard + 4);

    const reportedAfter = parsePayload(await mcp.call("report"));
    expect(reportedAfter.clean).toBe(true);
  }, 90000);

  it("publish: правка кадра спрайта → POST publish → перезагрузка /remake/ и проверка изменения", async () => {
    // Возвращаемся из headless/level на заглавный экран и берём исходный дайджест.
    await mcp.call("open", { game: "dune" });
    const beforeReport = parsePayload(await mcp.call("report"));
    expect(beforeReport.clean).toBe(true);
    expect(beforeReport.state.phase).toBe("title");

    const published = await mcp.call("publish", {
      game: "dune",
      // Фикстура содержит native-сцену/exact-core: публикация — только явная сборка из своего ROM.
      mode: "own-rom-build",
      edit: {
        type: "sprite-frame",
        spriteId: "missile",
        frameId: "idle0",
        x: 0,
        y: 0,
        width: 16,
        height: 16,
        originX: 0,
        originY: 0,
      },
      probePixels: [{ x: 89, y: 69 }],
    });
    expect(published.isError, JSON.stringify(published)).toBeFalsy();
    const payload = parsePayload(published);
    expect(payload.ok).toBe(true);
    expect(payload.verified).toBe(true);
    expect(payload.digestChanged).toBe(true);
    expect(payload.publish.outputUrl).toBe("/remake/dune/");
    expect(payload.publish.legal).toMatchObject({
      publication: "own-rom-build",
      scope: "publishable",
    });
    expect(payload.revisionBefore).toBeTruthy();
    expect(payload.revisionAfter).not.toBe(payload.revisionBefore);
    expect(payload.edit.changeId).toBeTruthy();
    expect(payload.before.canvas.found).toBe(true);
    expect(payload.after.canvas.found).toBe(true);
    expect(payload.probes).toHaveLength(1);
    expect(payload.probes[0].before).not.toEqual(payload.probes[0].after);
    expect(payload.probes[0].changed).toBe(true);
    expect(payload.page.clean).toBe(true);
    expect(payload.page.error).toBe("");
    expect(payload.page.phase).toBe("title");

    const afterReport = parsePayload(await mcp.call("report"));
    expect(afterReport.clean).toBe(true);
    expect(afterReport.state.phase).toBe("title");
  }, 180000);
});
