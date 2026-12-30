import type * as http from "node:http";
import type { Browser, BrowserContext, Page } from "playwright-core";

export const REPO_ROOT: string;
export const WORKSPACE_BROWSERS_DIR: string;
export const REMAKE_CSP: string;

export interface BrowserDetection {
  available: boolean;
  executablePath: string | null;
  browsersPath: string | null;
  reason: string;
}

export interface LaunchBrowserOptions {
  headless?: boolean;
  args?: string[];
}

export interface BrowserPageReport {
  consoleErrors: string[];
  consoleWarnings: string[];
  pageErrors: string[];
  unhandledRejections: string[];
  securityPolicyViolations: Array<Record<string, unknown>>;
  failedRequests: string[];
  abortedRequests: string[];
  requests: Array<{ method: string; url: string }>;
}

export interface BrowserPageSession {
  context: BrowserContext;
  page: Page;
  report: BrowserPageReport;
  snapshotReport(): BrowserPageReport;
  close(): Promise<void>;
}

export interface RemakeDebugState {
  present: boolean;
  version?: unknown;
  demoMode?: unknown;
  isHeadless?: unknown;
  mode?: unknown;
  headlessReport?: unknown;
  nativeState?: unknown;
  snapshot?: unknown;
  phase?: unknown;
  status?: unknown;
  error?: unknown;
  fixedSteps?: unknown;
  events?: unknown;
  audioState?: unknown;
  modsState?: unknown;
  bindingsState?: unknown;
  overridesState?: unknown;
  campaignState?: unknown;
  campaignProgress?: unknown;
  campaignMissions?: unknown;
  campaignHud?: unknown;
  openLogicState?: unknown;
  lastLoadError?: unknown;
}

export interface CanvasDigest {
  found: boolean;
  width?: number;
  height?: number;
  nonBlack?: number;
  nonTransparent?: number;
  distinctColors?: number;
  fnv1a64?: string;
  error?: string;
}

export interface StaticServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  rootDir: string;
  close(): Promise<void>;
}

export interface StudioServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  extractedRoot: string;
  close(): Promise<void>;
}

export interface StudioServerOptions {
  workspaceRoot: string;
  extractedRoot?: string;
  publishService?: boolean | Record<string, unknown>;
}

export function detectBrowser(): BrowserDetection;
export function launchBrowser(options?: LaunchBrowserOptions): Promise<Browser>;
export function openBrowserPage(browser: Browser, options?: { viewport?: { width: number; height: number } }): Promise<BrowserPageSession>;
export function waitForRemakeDebug(page: Page, timeout?: number): Promise<void>;
export function waitForRemakeReady(page: Page, timeout?: number): Promise<void>;
export function getRemakeDebugState(page: Page): Promise<RemakeDebugState>;
export function getCanvasDigest(page: Page, selector?: string): Promise<CanvasDigest>;
export function takeElementScreenshot(page: Page, selector?: string): Promise<Buffer>;
export function startStaticServer(options: { rootDir: string; csp?: string }): Promise<StaticServerHandle>;
export function createDefaultPublishService(): Promise<Record<string, unknown>>;
export function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle>;
