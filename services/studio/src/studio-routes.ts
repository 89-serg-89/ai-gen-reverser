// Этап 13.4: HTTP-маршруты Studio UI.
// GET /studio/, /studio/<game>/, /studio/studio-client.js,
// GET/POST /studio/<game>/api/{state,revision,edit,diff},
// GET /studio/<game>/preview/{level,palette}/<id>.png.

import type * as http from "http";
import * as fs from "fs/promises";
import * as path from "path";
import { isInside } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { RemakePackValidationError } from "@ai-gen-reverser/contracts/remake-pack.js";
import { PngCodecError, diffPngBuffers, pngToDataUrl } from "./png.js";
import {
  RequestBodyError,
  readJsonBody,
  sendBuffer,
  sendErrorHtml,
  sendHtmlWithCsp,
  sendJson,
} from "./http.js";
import { STUDIO_CLIENT_JS, STUDIO_CLIENT_PATH } from "./studio-client-source.js";
import { StudioEditError, parseStudioEdit, applyStudioEdit } from "./studio-edit.js";
import {
  STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS,
  StudioLogicRegressionError,
  runStudioLogicRegression,
} from "./logic-regression.js";
import { StudioProjectError } from "./project-session.js";
import { ProjectRebaseError, rebaseProjectToBaseDetailed } from "./project-rebase.js";
import { checkProjectBase, resolveProjectPlan } from "@ai-gen-reverser/contracts/project.js";
import { MOD_HOOK_POINTS } from "@ai-gen-reverser/contracts/mods.js";
import {
  STUDIO_ASSISTANT_MAX_ACTIONS,
  STUDIO_ASSISTANT_MAX_PROMPT_CHARS,
  StudioAssistantError,
  runStudioAssistant,
  type StudioAssistantModel,
} from "./studio-assistant.js";
import { MAX_STUDIO_HEADLESS_FRAMES } from "./studio-headless.js";
import {
  STUDIO_PUBLISH_MODES,
  type StudioProjectExportOutcome,
  type StudioPublishBuildOutcome,
  type StudioPublishMode,
  type StudioPublishService,
} from "./studio-publish.js";
import {
  STUDIO_CSP,
  renderStudioIndexPage,
  renderStudioPage,
  type StudioFrameDiffView,
} from "./studio-render.js";
import {
  StudioWorkspaceError,
  loadStudioWorkspace,
  readStudioRevision,
  renderStudioLevelPreviewPng,
  renderStudioPalettePreviewPng,
  renderStudioTextPreviewPng,
  resolveStudioGameDir,
  saveStudioProject,
} from "./studio-workspace.js";

interface ReadGameFileResult {
  ok: true;
  bytes: Buffer;
}
interface ReadGameFileError {
  ok: false;
  status: number;
  message: string;
}

function isSafeRelPath(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isSafeRelativeGamePath(value: string): boolean {
  return isSafeRelPath(value);
}

async function readGameFile(gameDirReal: string, relPath: string): Promise<ReadGameFileResult | ReadGameFileError> {
  if (!isSafeRelPath(relPath)) return { ok: false, status: 400, message: "Unsafe path" };
  const abs = path.resolve(gameDirReal, ...relPath.split("/"));
  if (abs === gameDirReal || !isInside(gameDirReal, abs)) {
    return { ok: false, status: 403, message: "Forbidden path" };
  }
  try {
    const real = await fs.realpath(abs);
    if (real === gameDirReal || !isInside(gameDirReal, real)) {
      return { ok: false, status: 403, message: "Forbidden path" };
    }
    const stat = await fs.stat(real);
    if (!stat.isFile()) return { ok: false, status: 404, message: "Not found" };
    if (stat.size > 64 * 1024 * 1024) {
      return { ok: false, status: 413, message: "File is too large for Studio frame diff" };
    }
    return { ok: true, bytes: await fs.readFile(real) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, status: 404, message: "Not found" };
    throw error;
  }
}

function methodNotAllowed(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allow: string,
): void {
  sendBuffer(
    req,
    res,
    405,
    { "Content-Type": "text/plain; charset=utf-8", Allow: allow },
    "Method Not Allowed",
  );
}

function checkMethods(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  methods: readonly string[],
): boolean {
  const method = req.method ?? "GET";
  if (methods.includes(method)) return true;
  methodNotAllowed(req, res, methods.join(", "));
  return false;
}

async function listStudioGames(extractedRoot: string): Promise<Array<{
  name: string;
  hasBase: boolean;
  hasProject: boolean;
  hasWeb: boolean;
}>> {
  let entries;
  try {
    entries = await fs.readdir(extractedRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const exists = async (file: string): Promise<boolean> => {
    try {
      const stat = await fs.stat(file);
      return stat.isFile();
    } catch {
      return false;
    }
  };
  const games: Array<{ name: string; hasBase: boolean; hasProject: boolean; hasWeb: boolean }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    const dir = path.join(extractedRoot, entry.name);
    const hasBase =
      (await exists(path.join(dir, "remake", "base", "base.json"))) ||
      (await exists(path.join(dir, "remake", "pack.json")));
    const hasProject = await exists(path.join(dir, "remake", "project.json"));
    const hasWeb = await exists(path.join(dir, "remake", "web", "index.html"));
    games.push({ name: entry.name, hasBase, hasProject, hasWeb });
  }
  games.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return games;
}

async function computeFrameDiffView(params: {
  gameDirReal: string;
  game: string;
  left: string;
  right: string;
}): Promise<{ ok: true; view: StudioFrameDiffView } | { ok: false; status: number; message: string }> {
  const leftRead = await readGameFile(params.gameDirReal, params.left);
  if (!leftRead.ok) return { ok: false, status: leftRead.status, message: `left: ${leftRead.message}` };
  const rightRead = await readGameFile(params.gameDirReal, params.right);
  if (!rightRead.ok) return { ok: false, status: rightRead.status, message: `right: ${rightRead.message}` };
  try {
    const diff = diffPngBuffers(leftRead.bytes, rightRead.bytes);
    const { diff: _pixels, diffPng, ...stats } = diff;
    return {
      ok: true,
      view: {
        left: params.left,
        right: params.right,
        stats,
        diffDataUrl: pngToDataUrl(diffPng),
        leftDataUrl: pngToDataUrl(leftRead.bytes),
        rightDataUrl: pngToDataUrl(rightRead.bytes),
      },
    };
  } catch (error) {
    if (error instanceof PngCodecError) {
      return { ok: false, status: 422, message: error.message };
    }
    throw error;
  }
}

async function handleStudioPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  url: URL,
): Promise<void> {
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  const left = url.searchParams.get("left") ?? undefined;
  const right = url.searchParams.get("right") ?? undefined;
  let frameDiff: StudioFrameDiffView | null = null;
  if (left && right) {
    const gameDirReal = await resolveStudioGameDir(extractedRoot, game);
    const result = await computeFrameDiffView({ gameDirReal, game, left, right });
    if (!result.ok) {
      sendErrorHtml(req, res, result.status, result.message, STUDIO_CSP);
      return;
    }
    frameDiff = result.view;
  }
  const html = renderStudioPage({
    snapshot: workspace.snapshot,
    frameDiff,
    ...(left ? { selectedLeft: left } : {}),
    ...(right ? { selectedRight: right } : {}),
  });
  sendHtmlWithCsp(req, res, 200, html, STUDIO_CSP);
}

function checkSameOrigin(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const origin = req.headers.origin;
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      sendJson(req, res, 403, { ok: false, error: "Invalid Origin header" });
      return false;
    }
    if (originHost !== req.headers.host) {
      sendJson(req, res, 403, { ok: false, error: "Cross-origin edit is forbidden" });
      return false;
    }
  }
  return true;
}

export interface StudioRequestOptions {
  /** Этап 13.6: модель ассистента Studio (внедряется CLI-слоем; Studio не импортирует LLM-провайдера Extractor). */
  assistantModel?: StudioAssistantModel;
  /** Этап 13.7: сервис публикации/экспорта проекта (внедряется CLI-слоем; Studio не импортирует Builder). */
  publishService?: StudioPublishService;
  /** Корень workspace для внедрённого сервиса публикации. */
  workspaceRoot?: string;
}

function resolvePublishWorkspaceRoot(
  extractedRoot: string,
  options: StudioRequestOptions | undefined,
): string {
  return options?.workspaceRoot ?? path.dirname(extractedRoot);
}

async function handleStudioPublish(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  options: StudioRequestOptions | undefined,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  const rawBody = await readJsonBody(req, 64 * 1024);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    sendJson(req, res, 400, { ok: false, error: "Publish request body must be a JSON object" });
    return;
  }
  const publishBody = rawBody as Record<string, unknown>;
  for (const key of Object.keys(publishBody)) {
    if (key !== "mode") {
      sendJson(req, res, 400, { ok: false, error: `Unknown publish option: ${key}` });
      return;
    }
  }
  let publishMode: StudioPublishMode = "remake-project";
  if (publishBody.mode !== undefined) {
    if (
      typeof publishBody.mode !== "string" ||
      !(STUDIO_PUBLISH_MODES as readonly string[]).includes(publishBody.mode)
    ) {
      sendJson(req, res, 400, {
        ok: false,
        error: `Publish mode must be one of: ${STUDIO_PUBLISH_MODES.join(", ")}`,
      });
      return;
    }
    publishMode = publishBody.mode as StudioPublishMode;
  }
  if (!options?.publishService) {
    sendJson(req, res, 503, {
      ok: false,
      error:
        "Studio publish service is not configured (start the server with 'node dist/index.js web' or 'build-remake --serve')",
    });
    return;
  }
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project cannot be published because remake/project.json is invalid: ${workspace.projectError}`,
    });
    return;
  }
  if (workspace.project) {
    const compatibility = checkProjectBase(workspace.project, workspace.base);
    if (!compatibility.compatible) {
      sendJson(req, res, 409, {
        ok: false,
        error: "Project is not compatible with the current Base Pack (rebase required)",
        compatibility,
      });
      return;
    }
    const plan = resolveProjectPlan(workspace.project);
    if (!plan.ok) {
      sendJson(req, res, 409, {
        ok: false,
        error: `Project has ${plan.unresolved.length} unresolved layer conflict(s)`,
        conflicts: plan.unresolved,
      });
      return;
    }
  }
  let outcome: StudioPublishBuildOutcome;
  try {
    outcome = await options.publishService.build({
      game,
      workspaceRoot: resolvePublishWorkspaceRoot(extractedRoot, options),
      extractedRoot,
      mode: publishMode,
    });
  } catch (error) {
    sendJson(req, res, 422, {
      ok: false,
      error: `Publish failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  const reloaded = await loadStudioWorkspace(extractedRoot, game);
  const legal = outcome.legal ?? outcome.manifest.legal ?? null;
  sendJson(req, res, 200, {
    ok: true,
    game,
    published: true,
    output: {
      url: `/remake/${encodeURIComponent(game)}/`,
      packPath: outcome.packPath,
      basePath: outcome.basePath,
      ...(outcome.projectPath !== undefined ? { projectPath: outcome.projectPath } : {}),
      outputDir: outcome.outputDir,
      indexPath: outcome.indexPath,
      runtimePath: outcome.runtimePath,
      manifestPath: outcome.manifestPath,
      legal,
    },
    manifest: outcome.manifest,
    warnings: outcome.warnings,
    projectContentHash: reloaded.project?.contentHash ?? null,
    revision: reloaded.snapshot.revision,
    state: reloaded.snapshot,
  });
}

async function handleStudioExportProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  options: StudioRequestOptions | undefined,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  await readJsonBody(req, 64 * 1024);
  if (!options?.publishService) {
    sendJson(req, res, 503, {
      ok: false,
      error:
        "Studio export service is not configured (start the server with 'node dist/index.js web' or 'build-remake --serve')",
    });
    return;
  }
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project cannot be exported because remake/project.json is invalid: ${workspace.projectError}`,
    });
    return;
  }
  let outcome: StudioProjectExportOutcome;
  try {
    outcome = await options.publishService.exportProject({
      game,
      workspaceRoot: resolvePublishWorkspaceRoot(extractedRoot, options),
      extractedRoot,
    });
  } catch (error) {
    sendJson(req, res, 422, {
      ok: false,
      error: `Project export failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  const relativePath =
    outcome.relativePath !== undefined && isSafeRelativeGamePath(outcome.relativePath)
      ? outcome.relativePath
      : null;
  const rawUrl =
    relativePath !== null
      ? `/raw/${encodeURIComponent(game)}/${relativePath
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/")}`
      : null;
  const reloaded = await loadStudioWorkspace(extractedRoot, game);
  sendJson(req, res, 200, {
    ok: true,
    game,
    export: {
      path: outcome.exportPath,
      relativePath: relativePath,
      url: rawUrl,
      bytes: outcome.bytes,
      sha256: outcome.sha256,
      layers: outcome.layers,
      changes: outcome.changes,
      projectContentHash: outcome.projectContentHash,
      includes: { baseAssets: false, romImage: false },
    },
    warnings: outcome.warnings,
    projectContentHash: reloaded.project?.contentHash ?? null,
    revision: reloaded.snapshot.revision,
    state: reloaded.snapshot,
  });
}

async function handleStudioAssistant(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  options: StudioRequestOptions | undefined,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  const body = await readJsonBody(req, 64 * 1024);
  const raw =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (prompt.length === 0 || prompt.length > STUDIO_ASSISTANT_MAX_PROMPT_CHARS) {
    sendJson(req, res, 400, {
      ok: false,
      error: `prompt must be a non-empty string up to ${STUDIO_ASSISTANT_MAX_PROMPT_CHARS} characters`,
    });
    return;
  }
  if (raw.apply !== undefined && typeof raw.apply !== "boolean") {
    sendJson(req, res, 400, { ok: false, error: "apply must be a boolean" });
    return;
  }
  const apply = raw.apply !== false;
  let maxFrames: number | undefined;
  if (raw.maxFrames !== undefined) {
    if (
      typeof raw.maxFrames !== "number" ||
      !Number.isInteger(raw.maxFrames) ||
      raw.maxFrames < 1 ||
      raw.maxFrames > MAX_STUDIO_HEADLESS_FRAMES
    ) {
      sendJson(req, res, 400, {
        ok: false,
        error: `maxFrames must be an integer in 1..${MAX_STUDIO_HEADLESS_FRAMES}`,
      });
      return;
    }
    maxFrames = raw.maxFrames;
  }
  if (!options?.assistantModel) {
    sendJson(req, res, 503, {
      ok: false,
      error: "Studio assistant model is not configured (set OPENAI_API_KEY for the Studio server)",
    });
    return;
  }
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project cannot be edited by assistant because remake/project.json is invalid: ${workspace.projectError}`,
    });
    return;
  }
  if (
    workspace.project &&
    !checkProjectBase(workspace.project, workspace.base).compatible
  ) {
    sendJson(req, res, 409, {
      ok: false,
      error: "Project is not compatible with the current Base Pack (rebase required)",
    });
    return;
  }
  const result = await runStudioAssistant({
    game: workspace.game,
    base: workspace.base,
    project: workspace.project,
    baseAssets: workspace.baseAssets,
    prompt,
    model: options.assistantModel,
    ...(maxFrames !== undefined ? { maxFrames } : {}),
  });
  let saved = false;
  if (apply && result.accepted > 0 && result.project) {
    const latest = await loadStudioWorkspace(extractedRoot, game);
    if (latest.projectError) {
      sendJson(req, res, 409, {
        ok: false,
        error: `Project changed while assistant was running and is now invalid: ${latest.projectError}`,
      });
      return;
    }
    if ((latest.project?.contentHash ?? null) !== (workspace.project?.contentHash ?? null)) {
      sendJson(req, res, 409, {
        ok: false,
        error: "Project changed while assistant was running; retry the request",
      });
      return;
    }
    await saveStudioProject(extractedRoot, game, result.project);
    saved = true;
  }
  const reloaded = await loadStudioWorkspace(extractedRoot, game);
  sendJson(req, res, 200, {
    ok: true,
    message: result.message,
    applied: saved,
    dryRun: !apply,
    accepted: result.accepted,
    rejected: result.rejected,
    actions: result.actions,
    headless: {
      baseline: result.baselineHeadless,
      final: result.finalHeadless,
    },
    projectContentHash: result.project?.contentHash ?? null,
    revision: reloaded.snapshot.revision,
    state: reloaded.snapshot,
  });
}

async function handleStudioEdit(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  const body = await readJsonBody(req, 512 * 1024);
  const rawEdit =
    body && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "edit")
      ? (body as Record<string, unknown>).edit
      : body;
  const edit = parseStudioEdit(rawEdit);
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project cannot be edited because remake/project.json is invalid: ${workspace.projectError}`,
    });
    return;
  }
  const result = applyStudioEdit({
    base: workspace.base,
    project: workspace.project,
    edit,
    pack: workspace.previewPack,
    assets: workspace.previewAssets,
    baseAssets: workspace.baseAssets,
  });
  let logicRegression: ReturnType<typeof runStudioLogicRegression> | undefined;
  let logicRegressionError: string | undefined;
  if (result.layerKind === "patches" || result.layerKind === "overrides") {
    try {
      logicRegression = runStudioLogicRegression({
        base: workspace.base,
        baseAssets: workspace.baseAssets,
        before: workspace.project,
        after: result.project,
      });
    } catch (error) {
      if (error instanceof StudioLogicRegressionError) {
        logicRegressionError = error.message;
      } else {
        throw error;
      }
    }
  }
  await saveStudioProject(extractedRoot, game, result.project);
  const reloaded = await loadStudioWorkspace(extractedRoot, game);
  sendJson(req, res, 200, {
    ok: true,
    layerId: result.layerId,
    layerKind: result.layerKind,
    changeId: result.changeId,
    createdProject: result.createdProject,
    createdLayer: result.createdLayer,
    ...(logicRegression !== undefined ? { logicRegression } : {}),
    ...(logicRegressionError !== undefined ? { logicRegressionError } : {}),
    projectContentHash: result.project.contentHash,
    revision: reloaded.snapshot.revision,
    state: reloaded.snapshot,
  });
}

async function handleStudioRebase(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  const body = await readJsonBody(req, 64 * 1024);
  const options =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const allowConflicts = options.allowConflicts === true;
  const dryRun = options.dryRun === true;
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project cannot be rebased because remake/project.json is invalid: ${workspace.projectError}`,
    });
    return;
  }
  if (!workspace.project) {
    sendJson(req, res, 400, {
      ok: false,
      error: "Project is not opened; there is nothing to rebase",
    });
    return;
  }
  const gameDirAbs = await resolveStudioGameDir(extractedRoot, game);
  const baseDirCandidate = path.join(gameDirAbs, "remake", "base");
  const hasBaseJson = await fs
    .stat(path.join(baseDirCandidate, "base.json"))
    .then((stat) => stat.isFile())
    .catch(() => false);
  const baseDirAbs = hasBaseJson ? baseDirCandidate : path.join(gameDirAbs, "remake");
  let result: ReturnType<typeof rebaseProjectToBaseDetailed>;
  try {
    result = rebaseProjectToBaseDetailed(workspace.project, workspace.base, {
      newBaseDirAbs: baseDirAbs,
      onConflict: "keep",
    });
  } catch (error) {
    if (error instanceof ProjectRebaseError) {
      sendJson(req, res, 409, { ok: false, error: error.message, report: error.report ?? null });
      return;
    }
    throw error;
  }
  if (!result.report.ok && !allowConflicts) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Rebase conflicts: ${result.report.conflicts.length}`,
      report: result.report,
    });
    return;
  }
  if (!dryRun && !result.report.unchanged) {
    await saveStudioProject(extractedRoot, game, result.project);
  }
  const reloaded = await loadStudioWorkspace(extractedRoot, game);
  sendJson(req, res, 200, {
    ok: true,
    report: result.report,
    projectContentHash: result.project.contentHash,
    revision: reloaded.snapshot.revision,
    state: reloaded.snapshot,
  });
}

async function handleStudioLogicRegression(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
): Promise<void> {
  if (!checkSameOrigin(req, res)) return;
  const body = await readJsonBody(req, 64 * 1024);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    sendJson(req, res, 400, { ok: false, error: "Logic regression body must be a JSON object" });
    return;
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== "scenarioIds") {
      sendJson(req, res, 400, { ok: false, error: `Unknown logic regression option: ${key}` });
      return;
    }
  }
  let scenarioIds: string[] | undefined;
  if (raw.scenarioIds !== undefined) {
    if (!Array.isArray(raw.scenarioIds)) {
      sendJson(req, res, 400, { ok: false, error: "scenarioIds must be an array of strings" });
      return;
    }
    if (
      raw.scenarioIds.length === 0 ||
      raw.scenarioIds.length > STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS ||
      !raw.scenarioIds.every((id) => typeof id === "string")
    ) {
      sendJson(req, res, 400, {
        ok: false,
        error: `scenarioIds must contain 1..${STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS} strings`,
      });
      return;
    }
    scenarioIds = raw.scenarioIds as string[];
  }
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (workspace.projectError) {
    sendJson(req, res, 409, {
      ok: false,
      error: `Project is invalid: ${workspace.projectError}`,
    });
    return;
  }
  const report = runStudioLogicRegression({
    base: workspace.base,
    baseAssets: workspace.baseAssets,
    before: null,
    after: workspace.project,
    ...(scenarioIds !== undefined ? { scenarioIds } : {}),
  });
  sendJson(req, res, 200, { ok: true, report });
}

async function handleStudioApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  rest: string[],
  url: URL,
  options?: StudioRequestOptions,
): Promise<void> {
  const [endpoint] = rest;
  if (endpoint === "state" && rest.length === 1) {
    if (!checkMethods(req, res, ["GET", "HEAD"])) return;
    const workspace = await loadStudioWorkspace(extractedRoot, game);
    sendJson(req, res, 200, workspace.snapshot);
    return;
  }
  if (endpoint === "revision" && rest.length === 1) {
    if (!checkMethods(req, res, ["GET", "HEAD"])) return;
    const info = await readStudioRevision(extractedRoot, game);
    sendJson(req, res, 200, { ...info, intervalMs: 1000 });
    return;
  }
  if (endpoint === "edit" && rest.length === 1) {
    if (!checkMethods(req, res, ["POST"])) return;
    await handleStudioEdit(req, res, extractedRoot, game);
    return;
  }
  if (endpoint === "rebase" && rest.length === 1) {
    if (!checkMethods(req, res, ["POST"])) return;
    await handleStudioRebase(req, res, extractedRoot, game);
    return;
  }
  if (endpoint === "logic-regression" && rest.length === 1) {
    if (!checkMethods(req, res, ["POST"])) return;
    await handleStudioLogicRegression(req, res, extractedRoot, game);
    return;
  }
  if (endpoint === "publish" && rest.length === 1) {
    if (!checkMethods(req, res, ["POST"])) return;
    await handleStudioPublish(req, res, extractedRoot, game, options);
    return;
  }
  if (endpoint === "export-project" && rest.length === 1) {
    if (!checkMethods(req, res, ["POST"])) return;
    await handleStudioExportProject(req, res, extractedRoot, game, options);
    return;
  }
  if (endpoint === "assistant" && rest.length === 1) {
    if (!checkMethods(req, res, ["GET", "HEAD", "POST"])) return;
    if (req.method === "POST") {
      await handleStudioAssistant(req, res, extractedRoot, game, options);
      return;
    }
    sendJson(req, res, 200, {
      ok: true,
      available: Boolean(options?.assistantModel),
      scope: "base-pack+markup+sdk",
      maxActions: STUDIO_ASSISTANT_MAX_ACTIONS,
      maxPromptChars: STUDIO_ASSISTANT_MAX_PROMPT_CHARS,
      maxHeadlessFrames: MAX_STUDIO_HEADLESS_FRAMES,
      hookPoints: MOD_HOOK_POINTS,
    });
    return;
  }
  if (endpoint === "diff" && rest.length === 1) {
    if (!checkMethods(req, res, ["GET", "HEAD"])) return;
    const left = url.searchParams.get("left") ?? "";
    const right = url.searchParams.get("right") ?? "";
    if (!left || !right) {
      sendJson(req, res, 400, { ok: false, error: "Query parameters 'left' and 'right' are required" });
      return;
    }
    const gameDirReal = await resolveStudioGameDir(extractedRoot, game);
    const result = await computeFrameDiffView({ gameDirReal, game, left, right });
    if (!result.ok) {
      sendJson(req, res, result.status, { ok: false, error: result.message });
      return;
    }
    sendJson(req, res, 200, {
      ok: true,
      left: result.view.left,
      right: result.view.right,
      stats: result.view.stats,
      diffDataUrl: result.view.diffDataUrl,
      leftDataUrl: result.view.leftDataUrl ?? null,
      rightDataUrl: result.view.rightDataUrl ?? null,
    });
    return;
  }
  sendErrorHtml(req, res, 404, "Studio API endpoint not found", STUDIO_CSP);
}

async function handleStudioPreview(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  game: string,
  rest: string[],
  url: URL,
): Promise<void> {
  if (rest[0] !== "level" && rest[0] !== "palette" && rest[0] !== "text") {
    sendErrorHtml(req, res, 404, "Studio preview not found", STUDIO_CSP);
    return;
  }
  if (rest.length !== 2 || !rest[1]!.endsWith(".png")) {
    sendErrorHtml(req, res, 404, "Studio preview not found", STUDIO_CSP);
    return;
  }
  const id = rest[1]!.slice(0, -4);
  const workspace = await loadStudioWorkspace(extractedRoot, game);
  if (rest[0] === "level") {
    const timeRaw = url.searchParams.get("t");
    const timeMs = timeRaw ? Number(timeRaw) : 0;
    if (!Number.isFinite(timeMs) || timeMs < 0) {
      sendErrorHtml(req, res, 400, "Invalid preview time", STUDIO_CSP);
      return;
    }
    const png = await renderStudioLevelPreviewPng(workspace, id, timeMs);
    sendBuffer(req, res, 200, { "Content-Type": "image/png", "Cache-Control": "no-store" }, png);
    return;
  }
  if (rest[0] === "text") {
    const png = await renderStudioTextPreviewPng(workspace, id);
    sendBuffer(req, res, 200, { "Content-Type": "image/png", "Cache-Control": "no-store" }, png);
    return;
  }
  const png = await renderStudioPalettePreviewPng(workspace, id);
  sendBuffer(req, res, 200, { "Content-Type": "image/png", "Cache-Control": "no-store" }, png);
}

/**
 * Обрабатывает маршруты /studio/*. `rest` — сегменты после /studio/.
 * Возвращает false для неизвестных путей (вызывающий отдаёт 404).
 */
export async function handleStudioRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  extractedRoot: string,
  rest: string[],
  options?: StudioRequestOptions,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    sendErrorHtml(req, res, 400, "Malformed URL", STUDIO_CSP);
    return;
  }
  try {
    if (rest.length === 1 && rest[0] === STUDIO_CLIENT_PATH.slice("/studio/".length)) {
      if (!checkMethods(req, res, ["GET", "HEAD"])) return;
      sendBuffer(
        req,
        res,
        200,
        {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'",
        },
        STUDIO_CLIENT_JS,
      );
      return;
    }
    if (rest.length === 0) {
      if (!checkMethods(req, res, ["GET", "HEAD"])) return;
      const games = await listStudioGames(extractedRoot);
      sendHtmlWithCsp(req, res, 200, renderStudioIndexPage(games), STUDIO_CSP);
      return;
    }
    const [game, ...tail] = rest;
    if (!game) {
      sendErrorHtml(req, res, 404, "Not found", STUDIO_CSP);
      return;
    }
    if (tail.length === 0) {
      if (!checkMethods(req, res, ["GET", "HEAD"])) return;
      await handleStudioPage(req, res, extractedRoot, game, url);
      return;
    }
    if (tail[0] === "api") {
      await handleStudioApi(req, res, extractedRoot, game, tail.slice(1), url, options);
      return;
    }
    if (tail[0] === "preview") {
      if (!checkMethods(req, res, ["GET", "HEAD"])) return;
      await handleStudioPreview(req, res, extractedRoot, game, tail.slice(1), url);
      return;
    }
    sendErrorHtml(req, res, 404, "Studio page not found", STUDIO_CSP);
  } catch (error) {
    const status =
      error instanceof RequestBodyError
        ? error.status
        : error instanceof StudioWorkspaceError
          ? error.status
          : error instanceof StudioAssistantError
            ? error.status
            : error instanceof StudioEditError ||
                error instanceof StudioProjectError ||
                error instanceof StudioLogicRegressionError ||
                error instanceof RemakePackValidationError
              ? 400
            : error instanceof PngCodecError
              ? 422
              : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (rest.some((segment) => segment === "api")) {
      sendJson(req, res, status, { ok: false, error: message });
    } else {
      sendErrorHtml(req, res, status, message, STUDIO_CSP);
    }
  }
}
