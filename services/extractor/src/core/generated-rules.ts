// Этап 14.3: автогенерация правил и данных без адаптеров под игру.
// Собирает детерминированный отчёт `generated-rules` v1 и готовый GameplayAsset
// (сущности, размещения, правила победы/поражения, таблицы, константы, entryPoints)
// из авторазборщиков (code-map, data-map, mutability-markup, lifted-program, config)
// и явных ручных патчей. Никаких ветвлений по id игры и LLM.

import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  GENERATED_RULES_FORMAT,
  GENERATED_RULES_GENERATOR,
  GENERATED_RULES_GENERATOR_VERSION,
  GENERATED_RULES_SCHEMA_VERSION,
  computeGeneratedRulesHash,
  parseGeneratedRules,
  stringifyGeneratedRules,
  type GeneratedDataItem,
  type GeneratedRule,
  type GeneratedRuleKind,
  type GeneratedRuleSubsystem,
  type GeneratedRulesConfidence,
  type GeneratedRulesReport,
  type GeneratedRulesSources,
} from "@ai-gen-reverser/contracts/generated-rules.js";
import {
  buildGameplayAsset,
  extractDataTable,
  validateGameplayAsset,
  type DataTableFieldType,
  type ExtractedDataField,
  type ExtractedDataTable,
  type GameplayAsset,
  type GameplayEntity,
  type GameplayEntityPlacement,
  type GameplayEntryPoint,
} from "@ai-gen-reverser/contracts/gameplay.js";
import type { LiftedFunction, LiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import { parseLiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import { analyzeRomCodeMap } from "./code-map.js";
import { analyzeRomDataMap, type DataMapReport } from "./data-map.js";

export const GENERATED_RULES_DEFAULT_MAX_ENTITIES = 32;
export const GENERATED_RULES_DEFAULT_MAX_PLACEMENTS = 32;
export const GENERATED_RULES_DEFAULT_MAX_ENEMIES_PER_TYPE = 2;
export const GENERATED_RULES_DEFAULT_MAX_TABLES = 16;
export const GENERATED_RULES_DEFAULT_MAX_TABLE_ROWS = 256;
export const GENERATED_RULES_DEFAULT_MAX_CONSTANTS = 64;
export const GENERATED_RULES_DEFAULT_MAX_TEXTS = 16;
export const GENERATED_RULES_DEFAULT_MAX_ENTRY_POINTS = 16;

const GAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class GeneratedRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeneratedRulesError";
  }
}

export interface GeneratedRulesLevelContext {
  id?: string;
  title?: string;
  spawn?: { x: number; y: number };
  width?: number;
  height?: number;
}

export interface GenerateRulesLimits {
  maxEntities?: number;
  maxPlacements?: number;
  maxEnemiesPerType?: number;
  maxTables?: number;
  maxTableRows?: number;
  maxConstants?: number;
  maxTexts?: number;
  maxEntryPoints?: number;
}

export interface GenerateRulesOptions {
  /** Id игры; по умолчанию `rom_<sha256[0..8]>`. */
  game?: string;
  /** Ручной GameConfig (gameplay/logic.data/graphics.sprites/logic.functions). */
  config?: unknown;
  /** Ручной GameplayAsset (schemaVersion 1) или GameplayConfig как явный патч поверх автогенерации. */
  gameplay?: unknown;
  /** Отчёт `mutability-markup` v1 (или его `markup`) либо BasePack.markup. */
  markup?: unknown;
  /** Готовый отчёт `code-map` v1; иначе строится статически из ROM. */
  codeMap?: unknown;
  /** Готовый отчёт `data-map` v1; иначе строится статически из ROM. */
  dataMap?: unknown;
  /** Готовый отчёт `lifted-program` v1; добавляет правила подсистем. */
  lifted?: unknown;
  /** Контекст уровня/вьюпорта для стартовых позиций (без ROM-полей). */
  level?: GeneratedRulesLevelContext;
  viewport?: { width?: number; height?: number };
  limits?: GenerateRulesLimits;
}

interface MarkupEntity {
  id: string;
  name?: string;
  kind?: string;
  gameplayType?: string;
  spriteId?: string;
  confidence?: string;
  evidence: string[];
}

interface MarkupFunction {
  id: string;
  name?: string;
  key?: string;
  address?: number;
  description?: string;
  confidence?: string;
  evidence: string[];
}

interface MarkupBinding {
  id?: string;
  kind?: string;
  role?: string;
  name?: string;
  confidence?: string;
  evidence?: string[];
}

interface NormalizedMarkup {
  provided: boolean;
  entities: MarkupEntity[];
  functions: MarkupFunction[];
  bindings: MarkupBinding[];
}

interface CodeFunctionInfo {
  key: string;
  name?: string;
  address: number;
  description?: string;
  subsystem?: string;
  confidence?: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalEntity {
  entity: GameplayEntity;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
  generated: boolean;
}

interface InternalPlacement {
  placement: GameplayEntityPlacement;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalTable {
  table: ExtractedDataTable;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalConstant {
  name: string;
  value: number;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalEntryPoint {
  entry: GameplayEntryPoint;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalText {
  id: string;
  name: string;
  address: number;
  text: string;
  byteLength: number;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface InternalRuleMeta {
  confidence: GeneratedRulesConfidence;
  evidence: string[];
}

interface ParsedPatch {
  source: "config" | "gameplay";
  asset: GameplayAsset;
}

const SUBSYSTEM_ORDER: GeneratedRuleSubsystem[] = [
  "input",
  "movement",
  "ai",
  "combat",
  "hud",
  "menu",
  "map",
  "audio",
  "video",
  "system",
  "other",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeConfidence(value: unknown): GeneratedRulesConfidence {
  return value === "high" || value === "medium" ? value : value === "low" ? "low" : "low";
}

function confidenceRank(value: GeneratedRulesConfidence): number {
  return value === "high" ? 2 : value === "medium" ? 1 : 0;
}

function worstConfidence(values: readonly GeneratedRulesConfidence[]): GeneratedRulesConfidence {
  if (values.length === 0) return "low";
  let worst = values[0]!;
  for (const value of values) {
    if (confidenceRank(value) < confidenceRank(worst)) worst = value;
  }
  return worst;
}

function addEvidence(target: string[], values: readonly (string | undefined)[], max = 12): void {
  for (const value of values) {
    const text = nonEmptyString(value);
    if (!text) continue;
    const clipped = text.length > 500 ? `${text.slice(0, 499)}…` : text;
    if (!target.includes(clipped)) target.push(clipped);
  }
  if (target.length > max) target.splice(0, target.length - max);
}

function finalizeEvidence(values: readonly string[], fallback = "generated:heuristic"): string[] {
  const unique = [...new Set(values.filter((value) => value.length > 0))].slice(0, 32);
  return unique.length > 0 ? unique : [fallback];
}

function hex6(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

function parseAddress(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]{1,6}$/.test(trimmed)) return Number.parseInt(trimmed.slice(2), 16);
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff) return parsed;
    }
  }
  return undefined;
}

function safeKey(raw: unknown, fallback: string): string {
  let text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) text = fallback;
  text = text.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[^A-Za-z0-9]+/, "").replace(/_+$/g, "");
  if (text.length === 0) text = fallback;
  text = text.slice(0, 64);
  if (RESERVED_KEYS.has(text)) text = `${text}_value`;
  return SAFE_KEY_RE.test(text) ? text : fallback;
}

function safeParamName(raw: unknown, fallback: string): string {
  let text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) text = fallback;
  text = text.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^[^A-Za-z_]+/, "_");
  if (!PARAM_KEY_RE.test(text)) text = fallback;
  text = text.slice(0, 64);
  if (RESERVED_KEYS.has(text)) text = `${text}_value`;
  return text;
}

function uniqueName(base: string, used: Set<string>, maxLength = 64): string {
  let candidate = base.slice(0, maxLength);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let suffix = 2; suffix < 100_000; suffix++) {
    const tail = `_${suffix}`;
    candidate = `${base.slice(0, Math.max(1, maxLength - tail.length))}${tail}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  used.add(candidate);
  return candidate;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** SHA-256 GameplayAsset без поля provenance (для проверки, что файл не правился руками). */
export function computeGameplayAssetHash(asset: GameplayAsset): string {
  const { provenance: _ignored, ...rest } = asset;
  return sha256Hex(canonicalJson(rest));
}

/** true, если объект — нетронутый автогенерат (provenance + совпадающий gameplayHash). */
export function isGeneratedGameplayAsset(input: unknown): boolean {
  if (!isRecord(input)) return false;
  try {
    const asset = validateGameplayAsset(input);
    if (asset.provenance?.format !== "generated-rules") return false;
    return asset.provenance.gameplayHash === computeGameplayAssetHash(asset);
  } catch {
    return false;
  }
}

function readLimits(limits: GenerateRulesLimits | undefined): Required<GenerateRulesLimits> {
  const readPositive = (value: number | undefined, fallback: number, max: number): number =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
  return {
    maxEntities: readPositive(limits?.maxEntities, GENERATED_RULES_DEFAULT_MAX_ENTITIES, 1024),
    maxPlacements: readPositive(limits?.maxPlacements, GENERATED_RULES_DEFAULT_MAX_PLACEMENTS, 1024),
    maxEnemiesPerType: readPositive(limits?.maxEnemiesPerType, GENERATED_RULES_DEFAULT_MAX_ENEMIES_PER_TYPE, 16),
    maxTables: readPositive(limits?.maxTables, GENERATED_RULES_DEFAULT_MAX_TABLES, 128),
    maxTableRows: readPositive(limits?.maxTableRows, GENERATED_RULES_DEFAULT_MAX_TABLE_ROWS, 4096),
    maxConstants: readPositive(limits?.maxConstants, GENERATED_RULES_DEFAULT_MAX_CONSTANTS, 512),
    maxTexts: readPositive(limits?.maxTexts, GENERATED_RULES_DEFAULT_MAX_TEXTS, 256),
    maxEntryPoints: readPositive(limits?.maxEntryPoints, GENERATED_RULES_DEFAULT_MAX_ENTRY_POINTS, 256),
  };
}

function readMarkup(input: unknown): NormalizedMarkup {
  if (!isRecord(input)) return { provided: false, entities: [], functions: [], bindings: [] };
  const source = isRecord(input.markup) ? input.markup : input;
  const entities: MarkupEntity[] = [];
  if (Array.isArray(source.entities)) {
    for (const raw of source.entities) {
      if (!isRecord(raw)) continue;
      const id = nonEmptyString(raw.id);
      if (!id) continue;
      entities.push({
        id,
        ...(nonEmptyString(raw.name) !== undefined ? { name: nonEmptyString(raw.name)! } : {}),
        ...(nonEmptyString(raw.kind) !== undefined ? { kind: nonEmptyString(raw.kind)! } : {}),
        ...(nonEmptyString(raw.gameplayType) !== undefined
          ? { gameplayType: nonEmptyString(raw.gameplayType)! }
          : {}),
        ...(nonEmptyString(raw.spriteId) !== undefined ? { spriteId: nonEmptyString(raw.spriteId)! } : {}),
        ...(nonEmptyString(raw.confidence) !== undefined ? { confidence: nonEmptyString(raw.confidence)! } : {}),
        evidence: Array.isArray(raw.evidence)
          ? raw.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
          : [],
      });
    }
  }
  const functions: MarkupFunction[] = [];
  if (Array.isArray(source.functions)) {
    for (const raw of source.functions) {
      if (!isRecord(raw)) continue;
      const id = nonEmptyString(raw.id);
      const address = parseAddress(raw.address);
      if (!id || address === undefined) continue;
      functions.push({
        id,
        ...(nonEmptyString(raw.name) !== undefined ? { name: nonEmptyString(raw.name)! } : {}),
        ...(nonEmptyString(raw.key) !== undefined ? { key: nonEmptyString(raw.key)! } : {}),
        address,
        ...(nonEmptyString(raw.description) !== undefined
          ? { description: nonEmptyString(raw.description)! }
          : {}),
        ...(nonEmptyString(raw.confidence) !== undefined ? { confidence: nonEmptyString(raw.confidence)! } : {}),
        evidence: Array.isArray(raw.evidence)
          ? raw.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
          : [],
      });
    }
  }
  const bindings: MarkupBinding[] = [];
  if (Array.isArray(source.bindings)) {
    for (const raw of source.bindings) {
      if (!isRecord(raw)) continue;
      bindings.push({
        ...(nonEmptyString(raw.id) !== undefined ? { id: nonEmptyString(raw.id)! } : {}),
        ...(nonEmptyString(raw.kind) !== undefined ? { kind: nonEmptyString(raw.kind)! } : {}),
        ...(nonEmptyString(raw.role) !== undefined ? { role: nonEmptyString(raw.role)! } : {}),
        ...(nonEmptyString(raw.name) !== undefined ? { name: nonEmptyString(raw.name)! } : {}),
        ...(nonEmptyString(raw.confidence) !== undefined ? { confidence: nonEmptyString(raw.confidence)! } : {}),
        ...(Array.isArray(raw.evidence)
          ? { evidence: raw.evidence.filter((item): item is string => typeof item === "string") }
          : {}),
      });
    }
  }
  return {
    provided: isRecord(input.markup) || Array.isArray(source.entities) || Array.isArray(source.functions) || Array.isArray(source.bindings),
    entities,
    functions,
    bindings,
  };
}

function readCodeMap(input: unknown): { functions: CodeFunctionInfo[]; provided: boolean } {
  if (!isRecord(input) || !Array.isArray(input.functions)) return { functions: [], provided: false };
  const functions: CodeFunctionInfo[] = [];
  for (const raw of input.functions) {
    if (!isRecord(raw)) continue;
    const address = parseAddress(raw.address);
    const key = nonEmptyString(raw.key) ?? (address !== undefined ? hex6(address) : undefined);
    if (address === undefined || !key) continue;
    const candidates = Array.isArray(raw.nameCandidates) ? raw.nameCandidates : [];
    let name: string | undefined;
    let description: string | undefined;
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      if (!name && nonEmptyString(candidate.name)) {
        name = nonEmptyString(candidate.name);
        description = nonEmptyString(candidate.description);
      }
    }
    const evidence = [`code-map:function:${key}`];
    if (raw.reachedByFuzz === true) evidence.push("code-map:fuzz-reached");
    functions.push({
      key,
      ...(name !== undefined ? { name } : {}),
      address,
      ...(description !== undefined ? { description } : {}),
      evidence,
    });
  }
  return { functions, provided: true };
}

function readDataMap(input: unknown): { report: DataMapReport | null; provided: boolean } {
  if (!isRecord(input)) return { report: null, provided: false };
  if (!Array.isArray(input.tables) || !Array.isArray(input.texts) || !Array.isArray(input.rules)) {
    return { report: null, provided: false };
  }
  return { report: input as unknown as DataMapReport, provided: true };
}

function readLifted(input: unknown): LiftedProgram | null {
  if (input === undefined || input === null) return null;
  return parseLiftedProgram(input);
}

function readAvailableSprites(config: unknown): string[] {
  if (!isRecord(config) || !isRecord(config.graphics) || !isRecord(config.graphics.sprites)) return [];
  return Object.keys(config.graphics.sprites).sort();
}

function buildPatchFromConfig(
  rom: Uint8Array,
  game: string,
  config: unknown,
  warnings: string[],
): GameplayAsset | null {
  if (!isRecord(config)) return null;
  const gameplay = isRecord(config.gameplay) ? config.gameplay : undefined;
  const logic = isRecord(config.logic) && isRecord(config.logic.data) ? config.logic.data : undefined;
  if (!gameplay && !logic) return null;
  try {
    return validateGameplayAsset(
      buildGameplayAsset({
        game,
        rom,
        ...(gameplay !== undefined ? { gameplay } : {}),
        ...(logic !== undefined ? { logicData: logic } : {}),
      }),
    );
  } catch (error) {
    warnings.push(
      `config: gameplay/logic.data could not be applied as manual patch (${error instanceof Error ? error.message : String(error)}); skipped`,
    );
    return null;
  }
}

function parseManualGameplay(
  rom: Uint8Array,
  game: string,
  input: unknown,
): { asset: GameplayAsset; generated: boolean } | null {
  if (input === undefined || input === null) return null;
  if (!isRecord(input)) throw new GeneratedRulesError("gameplay input must be a JSON object");
  const looksLikeAsset = input.schemaVersion !== undefined || Array.isArray(input.tables);
  if (looksLikeAsset) {
    if (input.schemaVersion !== 1) {
      throw new GeneratedRulesError(`gameplay asset schemaVersion must be 1, got '${String(input.schemaVersion)}'`);
    }
    let asset: GameplayAsset;
    try {
      asset = validateGameplayAsset(input);
    } catch (error) {
      throw new GeneratedRulesError(
        `invalid gameplay asset: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (asset.game !== game) {
      throw new GeneratedRulesError(`gameplay asset game '${asset.game}' does not match game '${game}'`);
    }
    const generated =
      asset.provenance?.format === "generated-rules" &&
      asset.provenance.gameplayHash === computeGameplayAssetHash(asset);
    return { asset, generated };
  }
  try {
    return { asset: validateGameplayAsset(buildGameplayAsset({ game, rom, gameplay: input })), generated: false };
  } catch (error) {
    throw new GeneratedRulesError(
      `invalid gameplay config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type EntityRole = "player" | "enemy" | "item" | "projectile" | "neutral";

function inferEntityRole(
  kind: string | undefined,
  text: string,
): EntityRole {
  const kindText = (kind ?? "").toLowerCase();
  const lowered = text.toLowerCase();
  if (kindText === "player" || /(?:^|[^a-z])(player|hero|protagonist|ship|игрок)(?:$|[^a-z])/.test(lowered)) {
    return "player";
  }
  if (kindText === "enemy" || /(?:^|[^a-z])(enemy|enemies|foe|monster|boss|opponent|враг)(?:$|[^a-z])/.test(lowered)) {
    return "enemy";
  }
  if (kindText === "item" || /(?:^|[^a-z])(item|pickup|collectible|orb|coin|gem|bonus)(?:$|[^a-z])/.test(lowered)) {
    return "item";
  }
  if (kindText === "projectile" || /(?:^|[^a-z])(projectile|bullet|shot|laser|shell)(?:$|[^a-z])/.test(lowered)) {
    return "projectile";
  }
  return "neutral";
}

function defaultStatsForRole(role: EntityRole): Record<string, number> {
  switch (role) {
    case "player":
      return {
        hp: 3,
        damage: 1,
        fireCooldownMs: 180,
        projectileSpeed: 240,
        projectileLifeMs: 1200,
      };
    case "enemy":
      return { hp: 1, contactDamage: 1, contactCooldownMs: 800 };
    case "item":
      return { collectible: 1 };
    default:
      return {};
  }
}

function defaultSpeedForRole(role: EntityRole): number | undefined {
  if (role === "player") return 96;
  if (role === "enemy") return 24;
  return undefined;
}

function patchDetails(prefix: string, value: Record<string, unknown>): Record<string, string | number | boolean> {
  const details: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(value).sort()) {
    const raw = value[key];
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") continue;
    if (typeof raw === "number" && !Number.isFinite(raw)) continue;
    const name = safeParamName(key, "value");
    details[name] = typeof raw === "string" ? raw.slice(0, 512) : raw;
  }
  if (Object.keys(details).length === 0) details.source = prefix;
  return details;
}

function inferEntryRole(functionInfo: { name?: string; description?: string }): {
  name: string;
  subsystem: GeneratedRuleSubsystem;
  description: string;
} | null {
  const text = `${functionInfo.name ?? ""} ${functionInfo.description ?? ""}`.trim();
  if (text.length === 0) return null;
  const rules: Array<{ pattern: RegExp; name: string; subsystem: GeneratedRuleSubsystem; description: string }> = [
    { pattern: /(read|poll|scan).*(input|joy|controller|pad)|joystick|joypad|controller|input/i, name: "input", subsystem: "input", description: "Controller input processing" },
    { pattern: /vblank|wait.*frame|frame.*wait|vsync|vertical.*blank/i, name: "vblank", subsystem: "system", description: "Frame/VBlank synchronization" },
    { pattern: /(main|game|session|run).*loop|gameLoop|mainLoop/i, name: "loop", subsystem: "system", description: "Main game loop entry" },
    { pattern: /(entry|entrypoint|start|startup|boot|reset|init)/i, name: "entry", subsystem: "system", description: "Program entry point" },
    { pattern: /(menu|title|select).*(handle|update|process|init|draw)|menu/i, name: "menu", subsystem: "menu", description: "Menu flow" },
    { pattern: /(audio|sound|music|sfx|z80|ym2612|psg)/i, name: "audio", subsystem: "audio", description: "Audio driver control" },
    { pattern: /(hud|score|overlay|status)/i, name: "hud", subsystem: "hud", description: "HUD update" },
    { pattern: /(enemy|ai|npc)/i, name: "ai", subsystem: "ai", description: "Enemy/AI update" },
    { pattern: /(move|movement|position|velocity|scroll)/i, name: "movement", subsystem: "movement", description: "Movement update" },
    { pattern: /(combat|damage|attack|shoot|collision|hit)/i, name: "combat", subsystem: "combat", description: "Combat/collision update" },
    { pattern: /(render|draw|vdp|tile|sprite|graphics)/i, name: "render", subsystem: "video", description: "Video rendering" },
    { pattern: /(map|level|stage|room)/i, name: "map", subsystem: "map", description: "Map/level logic" },
    { pattern: /(update|tick|process|frame)/i, name: "update", subsystem: "other", description: "Per-frame update" },
  ];
  for (const rule of rules) {
    if (rule.pattern.test(text)) return rule;
  }
  return null;
}

function readNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseRuleFields(assetRules: GameplayAsset["rules"]): {
  player?: string;
  victoryCondition?: string;
  defeatCondition?: string;
  damageFormula?: string;
} {
  const out: { player?: string; victoryCondition?: string; defeatCondition?: string; damageFormula?: string } = {};
  if (nonEmptyString(assetRules.player)) out.player = nonEmptyString(assetRules.player)!;
  if (nonEmptyString(assetRules.victoryCondition)) out.victoryCondition = nonEmptyString(assetRules.victoryCondition)!;
  if (nonEmptyString(assetRules.defeatCondition)) out.defeatCondition = nonEmptyString(assetRules.defeatCondition)!;
  if (nonEmptyString(assetRules.damageFormula)) out.damageFormula = nonEmptyString(assetRules.damageFormula)!;
  return out;
}

function victoryKindFromPhrase(phrase: string, hasEnemies: boolean, hasCollectibles: boolean): string {
  const text = phrase.toLowerCase();
  if (text.includes("collect")) return "collectAll";
  if (text.includes("reach") || text.includes("goal") || text.includes("цел")) return "reachGoal";
  if (text.includes("survive") || text.includes("выжи")) return "surviveMs";
  if (
    text.includes("defeat") ||
    text.includes("destroy") ||
    text.includes("eliminate") ||
    text.includes("enem") ||
    text.includes("враг")
  ) {
    return "defeatEnemies";
  }
  if (hasEnemies) return "defeatEnemies";
  if (hasCollectibles) return "collectAll";
  return "reachGoal";
}

function defeatFromPhrase(phrase: string): { conditions: string[]; timeout: boolean } {
  const text = phrase.toLowerCase();
  const conditions: string[] = [];
  const timeout = text.includes("timeout") || text.includes("timer") || text.includes("врем");
  if (text.includes("dead") || text.includes("kill") || text.includes("hp") || text.includes("player") || !timeout) {
    conditions.push("playerDead");
  }
  if (timeout) conditions.push("timeout");
  if (conditions.length === 0) conditions.push("playerDead");
  return { conditions, timeout };
}

function readDataMapTables(
  rom: Uint8Array,
  dataMap: DataMapReport,
  maxTableRows: number,
): Array<{ table: ExtractedDataTable; confidence: GeneratedRulesConfidence; evidence: string[] }> {
  const usedIds = new Set<string>();
  const out: Array<{ table: ExtractedDataTable; confidence: GeneratedRulesConfidence; evidence: string[] }> = [];
  const candidates = [...dataMap.tables].sort((a, b) => {
    const aAddr = readNumberValue(a.address) ?? 0;
    const bAddr = readNumberValue(b.address) ?? 0;
    return aAddr - bAddr || String(a.id).localeCompare(String(b.id));
  });
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const address = readNumberValue(candidate.address);
    const elementSize = readNumberValue(candidate.elementSize);
    const elementCount = readNumberValue(candidate.elementCount);
    const recordStride = readNumberValue(candidate.recordStride);
    const encoding = candidate.encoding;
    if (
      address === undefined ||
      !Number.isInteger(address) ||
      address < 0 ||
      address > 0xffffff ||
      (elementSize !== 1 && elementSize !== 2 && elementSize !== 4) ||
      elementCount === undefined ||
      !Number.isInteger(elementCount) ||
      elementCount < 1 ||
      recordStride === undefined ||
      !Number.isInteger(recordStride) ||
      recordStride < 1 ||
      recordStride > 256 ||
      (encoding !== "u8" && encoding !== "u16be" && encoding !== "u32be")
    ) {
      continue;
    }
    if (encoding === "u8" && elementSize !== 1) continue;
    if (encoding === "u16be" && elementSize !== 2) continue;
    if (encoding === "u32be" && elementSize !== 4) continue;
    const maxRows = Math.floor((rom.length - address) / recordStride);
    if (maxRows < 1) continue;
    const count = Math.min(elementCount, maxRows, maxTableRows);
    if (count < 1) continue;
    const fieldType: DataTableFieldType = encoding === "u8" ? "u8" : encoding === "u16be" ? "u16" : "u32";
    const fieldSize = elementSize;
    const fields: ExtractedDataField[] = [];
    const fieldCount = Math.max(1, Math.min(64, Math.floor(recordStride / fieldSize)));
    for (let index = 0; index < fieldCount; index++) {
      const offset = index * fieldSize;
      if (offset + fieldSize > recordStride) break;
      fields.push({
        name: fieldCount === 1 ? "value" : `value${index}`,
        offset,
        type: fieldType,
      });
    }
    if (fields.length === 0) continue;
    const rawId = nonEmptyString(candidate.id);
    const baseId = rawId && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawId) ? rawId : `table_${hex6(address).slice(2)}`;
    const id = uniqueName(baseId, usedIds, 64);
    try {
      const table = extractDataTable(rom, id, {
        address: hex6(address),
        entrySize: recordStride,
        count,
        fields,
      });
      const candidateEvidence = Array.isArray(candidate.evidence)
        ? candidate.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
      out.push({
        table,
        confidence: normalizeConfidence(candidate.confidence),
        evidence: finalizeEvidence([`data-map:table:${rawId ?? hex6(address)}`, ...candidateEvidence]),
      });
    } catch {
      // Некорректный кандидат (например, пересечение с концом ROM) пропускается.
    }
  }
  return out;
}

function readDataMapRules(dataMap: DataMapReport): Array<{
  id: string;
  role: string;
  value: number;
  confidence: GeneratedRulesConfidence;
  evidence: string[];
  functionKeys: string[];
}> {
  const out: Array<{
    id: string;
    role: string;
    value: number;
    confidence: GeneratedRulesConfidence;
    evidence: string[];
    functionKeys: string[];
  }> = [];
  const candidates = [...dataMap.rules].sort((a, b) => {
    const aValue = readNumberValue(a.value) ?? 0;
    const bValue = readNumberValue(b.value) ?? 0;
    return aValue - bValue || String(a.id).localeCompare(String(b.id));
  });
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const value = readNumberValue(candidate.value);
    const role = nonEmptyString(candidate.role) ?? "constant";
    if (value === undefined || !Number.isFinite(value)) continue;
    if (value === 0 || value === 1 || !Number.isSafeInteger(value)) continue;
    if (Math.abs(value) > 0x7fffffff) continue;
    const occurrences = Array.isArray(candidate.occurrences) ? candidate.occurrences : [];
    const functionKeys = [
      ...new Set(
        occurrences
          .map((occ) => (isRecord(occ) ? nonEmptyString(occ.functionKey) : undefined))
          .filter((key): key is string => key !== undefined),
      ),
    ].sort();
    const candidateEvidence = Array.isArray(candidate.evidence)
      ? candidate.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    out.push({
      id: nonEmptyString(candidate.id) ?? `rule_${value}`,
      role,
      value,
      confidence: normalizeConfidence(candidate.confidence),
      evidence: finalizeEvidence([`data-map:rule:${nonEmptyString(candidate.id) ?? value}`, ...candidateEvidence]),
      functionKeys,
    });
  }
  return out;
}

function readDataMapTexts(dataMap: DataMapReport): InternalText[] {
  const out: InternalText[] = [];
  const usedIds = new Set<string>();
  const candidates = [...dataMap.texts].sort((a, b) => {
    const aAddr = readNumberValue(a.address) ?? 0;
    const bAddr = readNumberValue(b.address) ?? 0;
    return aAddr - bAddr || String(a.id).localeCompare(String(b.id));
  });
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const address = readNumberValue(candidate.address);
    const text = nonEmptyString(candidate.text);
    if (address === undefined || !Number.isInteger(address) || address < 0 || address > 0xffffff || !text) continue;
    const rawId = nonEmptyString(candidate.id) ?? `text_${hex6(address).slice(2)}`;
    const id = uniqueName(safeKey(rawId, `text_${hex6(address).slice(2)}`), usedIds, 64);
    const candidateEvidence = Array.isArray(candidate.evidence)
      ? candidate.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    out.push({
      id,
      name: id,
      address,
      text,
      byteLength: Math.max(0, Math.round(readNumberValue(candidate.byteLength) ?? 0)),
      confidence: normalizeConfidence(candidate.confidence),
      evidence: finalizeEvidence([`data-map:text:${rawId}`, ...candidateEvidence]),
    });
  }
  return out;
}

/**
 * Генерирует `generated-rules` v1 и GameplayAsset детерминированно из ROM и
 * авторазборщиков. Никаких адаптеров под конкретную игру и вызовов LLM.
 */
export function generateRules(rom: Uint8Array, options: GenerateRulesOptions = {}): GeneratedRulesReport {
  if (!(rom instanceof Uint8Array) || rom.length < 0x200) {
    throw new GeneratedRulesError("ROM must be a Uint8Array of at least 0x200 bytes");
  }
  const romSha = sha256Hex(rom);
  const game = options.game ?? `rom_${romSha.slice(0, 8)}`;
  if (!GAME_ID_RE.test(game)) throw new GeneratedRulesError(`invalid game id '${game}'`);
  const limits = readLimits(options.limits);
  const warnings: string[] = [];

  const markup = readMarkup(options.markup);
  const availableSprites = readAvailableSprites(options.config);

  const codeMapExplicit = options.codeMap !== undefined;
  const codeMapInput = codeMapExplicit ? readCodeMap(options.codeMap) : null;
  if (codeMapExplicit && (!codeMapInput || !codeMapInput.provided)) {
    throw new GeneratedRulesError("codeMap input must be a code-map report with functions[]");
  }
  const codeMap = codeMapInput?.provided
    ? codeMapInput
    : readCodeMap(analyzeRomCodeMap(rom, { fuzz: false }));

  const dataMapExplicit = options.dataMap !== undefined;
  const dataMapInput = dataMapExplicit ? readDataMap(options.dataMap) : null;
  if (dataMapExplicit && (!dataMapInput || !dataMapInput.provided || !dataMapInput.report)) {
    throw new GeneratedRulesError("dataMap input must be a data-map report with tables[], texts[] and rules[]");
  }
  const dataMap = dataMapInput?.provided && dataMapInput.report
    ? dataMapInput.report
    : analyzeRomDataMap(rom, { fuzz: false });

  const lifted = readLifted(options.lifted);

  const configPatch = buildPatchFromConfig(rom, game, options.config, warnings);
  const manualParsed = parseManualGameplay(rom, game, options.gameplay);
  // Нетронутый автогенерат (provenance + совпавший gameplayHash) не считается ручным патчем:
  // иначе повторный запуск/extract-all повышал бы confidence и плодил дубли.
  const manualGameplayPatch = manualParsed && !manualParsed.generated ? manualParsed.asset : null;
  const manualGameplayProvided = manualGameplayPatch !== null;
  const patches: ParsedPatch[] = [];
  if (configPatch) patches.push({ source: "config", asset: configPatch });
  if (manualGameplayPatch) patches.push({ source: "gameplay", asset: manualGameplayPatch });

  // --- 1. Сущности из markup (без конфига/ручного gameplay). ---
  const entities = new Map<string, InternalEntity>();
  const addEntity = (internal: InternalEntity): void => {
    const id = internal.entity.id;
    if (entities.has(id)) {
      const existing = entities.get(id)!;
      addEvidence(existing.evidence, internal.evidence);
      return;
    }
    if (entities.size >= limits.maxEntities) {
      warnings.push(`entity limit ${limits.maxEntities} reached; skipped '${id}'`);
      return;
    }
    entities.set(id, internal);
  };

  for (const raw of markup.entities) {
    const text = `${raw.gameplayType ?? ""} ${raw.name ?? ""} ${raw.id}`;
    const role = inferEntityRole(raw.kind, text);
    const baseId = safeKey(raw.gameplayType ?? raw.name ?? raw.id.replace(/^entity:/, ""), "entity");
    if (entities.has(baseId)) continue;
    const sprite =
      raw.spriteId ??
      availableSprites.find((candidate) => candidate.toLowerCase() === baseId.toLowerCase()) ??
      (raw.name ? availableSprites.find((candidate) => candidate.toLowerCase() === raw.name!.toLowerCase()) : undefined);
    const entity: GameplayEntity = {
      id: baseId,
      ...(raw.name !== undefined ? { name: raw.name } : { name: baseId }),
      ...(sprite !== undefined ? { sprite } : {}),
      faction: role === "player" ? "player" : role === "enemy" ? "enemy" : "neutral",
      stats: defaultStatsForRole(role),
      ...(defaultSpeedForRole(role) !== undefined ? { speed: defaultSpeedForRole(role)! } : {}),
      width: 16,
      height: 16,
    };
    addEntity({
      entity,
      confidence: normalizeConfidence(raw.confidence ?? "low"),
      evidence: finalizeEvidence([
        `markup:entity:${raw.id}`,
        ...raw.evidence,
        ...(raw.kind ? [`markup:kind:${raw.kind}`] : []),
      ]),
      generated: true,
    });
  }

  // --- 2. Ручные патчи сущностей/таблиц/констант/entryPoints/правил. ---
  const tableMap = new Map<string, InternalTable>();
  for (const auto of readDataMapTables(rom, dataMap, limits.maxTableRows)) {
    if (tableMap.size >= limits.maxTables) break;
    tableMap.set(auto.table.id, { table: auto.table, confidence: auto.confidence, evidence: auto.evidence });
  }

  const constants = new Map<string, InternalConstant>();
  const addConstant = (name: string, value: number, confidence: GeneratedRulesConfidence, evidence: string[]): void => {
    if (constants.has(name)) return;
    if (constants.size >= limits.maxConstants) {
      warnings.push(`constant limit ${limits.maxConstants} reached; skipped '${name}'`);
      return;
    }
    constants.set(name, { name, value, confidence, evidence: finalizeEvidence(evidence) });
  };

  const ruleMeta = new Map<string, InternalRuleMeta>();
  const markRule = (key: string, confidence: GeneratedRulesConfidence, evidence: string[]): void => {
    const existing = ruleMeta.get(key);
    if (!existing) {
      ruleMeta.set(key, { confidence, evidence: finalizeEvidence(evidence) });
      return;
    }
    if (confidenceRank(confidence) > confidenceRank(existing.confidence)) existing.confidence = confidence;
    addEvidence(existing.evidence, evidence);
  };

  let manualPlacements: InternalPlacement[] | null = null;
  const variables: Record<string, number> = {};
  const ruleFields: { player?: string; victoryCondition?: string; defeatCondition?: string; damageFormula?: string } = {};
  const entryPointMap = new Map<string, InternalEntryPoint>();
  let configEntitiesApplied = 0;
  let configTablesApplied = 0;
  let configConstantsApplied = 0;
  let configEntryPointsApplied = 0;
  let gameplayEntitiesApplied = 0;
  let gameplayPlacementsApplied = 0;
  let gameplayTablesApplied = 0;
  let gameplayEntryPointsApplied = 0;

  for (const patch of patches) {
    const source = patch.source;
    const asset = patch.asset;
    for (const [id, rawEntity] of Object.entries(asset.entities)) {
      const key = safeKey(rawEntity.id ?? id, "entity");
      if (!SAFE_KEY_RE.test(key)) continue;
      const entity: GameplayEntity = {
        ...rawEntity,
        id: key,
        stats: { ...rawEntity.stats },
      };
      const internal: InternalEntity = {
        entity,
        confidence: "high",
        evidence: finalizeEvidence([`${source}:entities.${id}`]),
        generated: false,
      };
      if (entities.has(key)) {
        const previous = entities.get(key)!;
        if (previous.generated) internal.evidence = finalizeEvidence([...internal.evidence, ...previous.evidence]);
        entities.set(key, internal);
      } else if (entities.size < limits.maxEntities) {
        entities.set(key, internal);
      } else {
        warnings.push(`entity limit ${limits.maxEntities} reached; skipped manual entity '${key}'`);
      }
      if (source === "config") configEntitiesApplied++;
      else gameplayEntitiesApplied++;
    }
    for (const table of asset.tables) {
      tableMap.set(table.id, {
        table: {
          ...table,
          fields: table.fields.map((field) => ({ ...field })),
          rows: table.rows.map((row) => ({ ...row })),
        },
        confidence: "high",
        evidence: finalizeEvidence([`${source}:tables.${table.id}`]),
      });
      if (source === "config") configTablesApplied++;
      else gameplayTablesApplied++;
    }
    for (const [name, value] of Object.entries(asset.constants)) {
      if (!Number.isFinite(value)) continue;
      constants.set(name, {
        name,
        value,
        confidence: "high",
        evidence: finalizeEvidence([`${source}:constants.${name}`]),
      });
      if (source === "config") configConstantsApplied++;
    }
    for (const [name, value] of Object.entries(asset.initialState.variables ?? {})) {
      if (Number.isFinite(value)) variables[name] = value;
    }
    if (asset.initialState.entities.length > 0) {
      manualPlacements = asset.initialState.entities.map((placement, index) => ({
        placement: {
          ...(placement.id !== undefined ? { id: placement.id } : {}),
          type: placement.type,
          x: placement.x,
          y: placement.y,
          stats: { ...placement.stats },
        },
        confidence: "high",
        evidence: finalizeEvidence([`${source}:initialState.entities[${index}]`]),
      }));
      if (source === "gameplay") gameplayPlacementsApplied = asset.initialState.entities.length;
    }
    for (const entry of asset.entryPoints) {
      if (!nonEmptyString(entry.name)) continue;
      entryPointMap.set(entry.name, {
        entry: { ...entry },
        confidence: "high",
        evidence: finalizeEvidence([`${source}:entryPoints.${entry.name}`]),
      });
      if (source === "config") configEntryPointsApplied++;
      else gameplayEntryPointsApplied++;
    }
    const fields = parseRuleFields(asset.rules);
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        (ruleFields as Record<string, string>)[key] = value;
        markRule(`rule:${key}`, "high", [`${source}:rules.${key}`]);
      }
    }
  }

  // --- 3. Добираем игрока/врагов, если разметка не дала сущностей. ---
  const hasPlayerEntity = (): boolean => [...entities.values()].some((item) => item.entity.faction === "player");
  const usedEntityIds = new Set(entities.keys());
  if (!hasPlayerEntity()) {
    const fallbackId = uniqueName("player", usedEntityIds, 64);
    const sprite = availableSprites.find((candidate) => /player|hero|ship/i.test(candidate));
    addEntity({
      entity: {
        id: fallbackId,
        name: "Player",
        ...(sprite !== undefined ? { sprite } : {}),
        faction: "player",
        stats: defaultStatsForRole("player"),
        speed: defaultSpeedForRole("player")!,
        width: 16,
        height: 16,
      },
      confidence: "low",
      evidence: finalizeEvidence(["fallback:no-player-entity"]),
      generated: true,
    });
    warnings.push(`no player entity evidence; generated fallback '${fallbackId}'`);
  }
  // --- 4. Игрок/правила победы и поражения. ---
  const sortedEntities = [...entities.values()].sort((a, b) => a.entity.id.localeCompare(b.entity.id));
  let playerType = ruleFields.player && entities.has(ruleFields.player) ? ruleFields.player : undefined;
  if (ruleFields.player && !playerType) {
    warnings.push(`manual rules.player '${ruleFields.player}' does not match any entity; ignored`);
  }
  if (!playerType) {
    playerType =
      sortedEntities.find((item) => item.entity.faction === "player")?.entity.id ??
      sortedEntities[0]?.entity.id ??
      "player";
  }
  const playerEntity = entities.get(playerType)!;
  const enemyEntities = sortedEntities.filter(
    (item) => item.entity.faction === "enemy" && item.entity.id !== playerType,
  );
  const collectibleEntities = sortedEntities.filter(
    (item) =>
      item.entity.faction === "neutral" &&
      item.entity.id !== playerType &&
      (item.entity.stats.collectible ?? 0) > 0,
  );
  const generatedVictoryPhrase =
    enemyEntities.length > 0
      ? "defeat all enemies"
      : collectibleEntities.length > 0
        ? "collect all items"
        : "reach goal";
  const victoryCondition = clipText(ruleFields.victoryCondition ?? generatedVictoryPhrase, 500);
  const victoryKind = victoryKindFromPhrase(
    victoryCondition,
    enemyEntities.length > 0,
    collectibleEntities.length > 0,
  );
  const victoryEvidence = finalizeEvidence([
    ...(ruleFields.victoryCondition ? ruleMeta.get("rule:victoryCondition")?.evidence ?? [] : []),
    ...enemyEntities.flatMap((item) => [`entity:enemy:${item.entity.id}`]),
    ...collectibleEntities.flatMap((item) => [`entity:collectible:${item.entity.id}`]),
    ...(ruleFields.victoryCondition ? [] : ["heuristic:victory"]),
  ]);
  markRule("rule:victory", ruleFields.victoryCondition ? "high" : "medium", victoryEvidence);

  // missionMs: ручные переменные/константы или правило data-map с таймерным контекстом.
  let missionMs =
    readNumberValue(variables.missionMs) ??
    readNumberValue(constants.get("missionMs")?.value) ??
    (readNumberValue(constants.get("missionSeconds")?.value) !== undefined
      ? readNumberValue(constants.get("missionSeconds")!.value)! * 1000
      : undefined);
  const missionEvidence: string[] = [];
  if (missionMs !== undefined) {
    missionEvidence.push("manual:missionMs");
  }
  if (missionMs === undefined) {
    const timerCandidates = readDataMapRules(dataMap)
      .filter(
        (candidate) =>
          candidate.role === "threshold" &&
          candidate.value >= 1000 &&
          candidate.value <= 3_600_000 &&
          candidate.functionKeys.some((key) => /timer|time|clock|countdown|mission|hud/i.test(key)),
      )
      .sort(
        (a, b) =>
          confidenceRank(b.confidence) - confidenceRank(a.confidence) ||
          b.value - a.value ||
          a.id.localeCompare(b.id),
      );
    if (timerCandidates.length > 0) {
      missionMs = timerCandidates[0]!.value;
      missionEvidence.push(...timerCandidates[0]!.evidence);
    }
  }
  const generatedDefeatPhrase = missionMs !== undefined ? "player dead or timeout" : "player dead";
  const defeatCondition = clipText(ruleFields.defeatCondition ?? generatedDefeatPhrase, 500);
  const defeat = defeatFromPhrase(defeatCondition);
  let effectiveMissionMs = missionMs;
  if (defeat.timeout && effectiveMissionMs === undefined) {
    effectiveMissionMs = 30000;
    warnings.push("defeat condition includes timeout without missionMs; using 30000");
  }
  if (effectiveMissionMs !== undefined && effectiveMissionMs > 0) {
    variables.missionMs = effectiveMissionMs;
  }
  const defeatEvidence = finalizeEvidence([
    ...(ruleFields.defeatCondition ? ruleMeta.get("rule:defeatCondition")?.evidence ?? [] : []),
    ...missionEvidence,
    ...(ruleFields.defeatCondition ? [] : ["heuristic:defeat"]),
  ]);
  markRule("rule:defeat", ruleFields.defeatCondition ? "high" : "medium", defeatEvidence);

  // --- 5. Константы из data-map (только числовые правила, без адресов). ---
  const usedConstantNames = new Set(constants.keys());
  const seenAutoConstants = new Set<string>();
  const dataMapRules = readDataMapRules(dataMap);
  for (const candidate of dataMapRules) {
    const rolePrefix = safeParamName(candidate.role, "rule");
    const semantic = `${rolePrefix}:${Math.abs(candidate.value)}`;
    if (seenAutoConstants.has(semantic)) continue;
    seenAutoConstants.add(semantic);
    const baseName = safeParamName(`${rolePrefix}_${Math.abs(candidate.value)}`, "rule_constant");
    if (constants.size >= limits.maxConstants) {
      warnings.push(`constant limit ${limits.maxConstants} reached; skipped '${baseName}'`);
      continue;
    }
    // Ручная/уже добавленная константа с тем же смыслом (role, value) не дублируется с суффиксом _2.
    if (
      [...constants.values()].some(
        (existing) =>
          existing.value === candidate.value &&
          (existing.name === baseName || existing.name.startsWith(`${rolePrefix}_`)),
      )
    ) {
      continue;
    }
    const name = uniqueName(baseName, usedConstantNames, 64);
    constants.set(name, {
      name,
      value: candidate.value,
      confidence: candidate.confidence,
      evidence: candidate.evidence,
    });
  }

  // --- 6. EntryPoints: config/gameplay уже добавлены; авто из code-map/lifted/markup. ---
  const functionInfos: CodeFunctionInfo[] = [];
  const functionKeys = new Set<string>();
  const addFunctionInfo = (info: CodeFunctionInfo): void => {
    const dedupeKey = `${info.address}:${info.name ?? info.key}`;
    if (functionKeys.has(dedupeKey)) return;
    functionKeys.add(dedupeKey);
    functionInfos.push(info);
  };
  for (const fn of codeMap.functions) addFunctionInfo(fn);
  for (const fn of markup.functions) {
    const existing = functionInfos.find((item) => item.address === fn.address);
    if (existing) {
      // Приоритет имён: markup > config > code-map (code-map может дать placeholder sub_XXXX).
      if (fn.name) existing.name = fn.name;
      if (fn.description) existing.description = fn.description;
      addEvidence(existing.evidence, fn.evidence);
      continue;
    }
    addFunctionInfo({
      key: fn.key ?? fn.id,
      ...(fn.name !== undefined ? { name: fn.name } : {}),
      address: fn.address!,
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(fn.confidence !== undefined ? { confidence: normalizeConfidence(fn.confidence) } : {}),
      evidence: finalizeEvidence([`markup:function:${fn.id}`, ...fn.evidence]),
    });
  }
  if (lifted) {
    for (const fn of lifted.functions) {
      const existing = functionInfos.find((item) => item.address === fn.entryAddress);
      if (existing) {
        if (fn.name) existing.name = fn.name;
        if (fn.description) existing.description = fn.description;
        existing.subsystem = fn.subsystem;
        addEvidence(existing.evidence, [`lifted:function:${fn.id}`]);
        continue;
      }
      addFunctionInfo({
        key: fn.key,
        name: fn.name,
        address: fn.entryAddress,
        ...(fn.description !== undefined ? { description: fn.description } : {}),
        subsystem: fn.subsystem,
        confidence: fn.subsystemConfidence,
        evidence: finalizeEvidence([`lifted:function:${fn.id}`]),
      });
    }
  }
  functionInfos.sort((a, b) => a.address - b.address || a.key.localeCompare(b.key));

  const usedEntryNames = new Set(entryPointMap.keys());
  let autoEntryCount = 0;
  for (const fn of functionInfos) {
    if (usedEntryNames.size >= limits.maxEntryPoints * 2) break;
    const role = inferEntryRole(fn);
    if (!role) continue;
    if (entryPointMap.size >= limits.maxEntryPoints) {
      warnings.push(`entry point limit ${limits.maxEntryPoints} reached; skipped '${role.name}'`);
      break;
    }
    // Тот же смысл entry point (роль + адрес) уже есть (например, из ручного патча/прошлого отчёта) — не плодим _2.
    const duplicateEntryPoint = [...entryPointMap.values()].some(
      (item) =>
        parseAddress(item.entry.address) === fn.address &&
        (item.entry.name === role.name || item.entry.description === role.description),
    );
    if (duplicateEntryPoint) continue;
    const name = uniqueName(role.name, usedEntryNames, 64);
    entryPointMap.set(name, {
      entry: {
        name,
        address: hex6(fn.address),
        description: role.description,
      },
      confidence: fn.confidence ?? "medium",
      evidence: finalizeEvidence([
        `auto-entry:${role.name}`,
        ...fn.evidence,
        ...(fn.name ? [`function:${fn.name}`] : []),
      ]),
    });
    autoEntryCount++;
  }
  if (autoEntryCount === 0 && sortedEntities.length > 0 && functionInfos.length > 0 && entryPointMap.size === 0) {
    const first = functionInfos[0]!;
    entryPointMap.set("entry", {
      entry: { name: "entry", address: hex6(first.address), description: "First detected code function" },
      confidence: "low",
      evidence: finalizeEvidence(["auto-entry:fallback", ...first.evidence]),
    });
  }

  // --- 7. Размещения: ручные или детерминированные от spawn/вьюпорта. ---
  const viewportWidth = clampInt(options.viewport?.width ?? 320, 8, 4096);
  const viewportHeight = clampInt(options.viewport?.height ?? 224, 8, 4096);
  const arenaWidth = clampInt(options.level?.width ?? viewportWidth, 8, 65536);
  const arenaHeight = clampInt(options.level?.height ?? viewportHeight, 8, 65536);
  const spawnX = clampInt(options.level?.spawn?.x ?? 48, 0, Math.max(0, arenaWidth - 1));
  const spawnY = clampInt(options.level?.spawn?.y ?? 112, 0, Math.max(0, arenaHeight - 1));
  const placements: InternalPlacement[] = [];
  if (manualPlacements !== null) {
    for (const item of manualPlacements) {
      if (placements.length >= limits.maxPlacements) {
        warnings.push(`placement limit ${limits.maxPlacements} reached; skipped manual placement '${item.placement.id ?? item.placement.type}'`);
        break;
      }
      placements.push(item);
    }
  } else {
    const playerPlacement: GameplayEntityPlacement = {
      id: "player",
      type: playerType,
      x: spawnX,
      y: spawnY,
      stats: {},
    };
    placements.push({
      placement: playerPlacement,
      confidence: options.level?.spawn !== undefined ? "medium" : "low",
      evidence: finalizeEvidence([
        options.level?.spawn !== undefined ? `level:spawn:${options.level?.id ?? "level"}` : "heuristic:default-spawn",
        ...playerEntity.evidence.map((entry) => `player:${entry}`),
      ]),
    });
    let enemyIndex = 0;
    for (const enemy of enemyEntities) {
      for (let copy = 0; copy < limits.maxEnemiesPerType; copy++) {
        if (placements.length >= limits.maxPlacements) break;
        const offsetX = copy === 0 ? 172 : 216;
        const offsetY = copy === 0 ? 0 : 32;
        const x = clampInt(
          Math.min(spawnX + offsetX, Math.max(8, arenaWidth - 24)),
          0,
          Math.max(0, arenaWidth - 1),
        );
        const y = clampInt(
          Math.min(spawnY + offsetY, Math.max(8, arenaHeight - 24)),
          0,
          Math.max(0, arenaHeight - 1),
        );
        const baseId = `${safeKey(enemy.entity.id, "enemy")}-${copy + 1}`;
        const id = uniqueName(
          baseId,
          new Set(placements.map((item) => item.placement.id ?? "")),
          64,
        );
        placements.push({
          placement: { id, type: enemy.entity.id, x, y, stats: {} },
          confidence: "low",
          evidence: finalizeEvidence([`heuristic:enemy-placement`, ...enemy.evidence]),
        });
        enemyIndex++;
      }
      if (placements.length >= limits.maxPlacements) break;
    }
    if (enemyIndex === 0 && enemyEntities.length > 0) {
      warnings.push("placement limit reached before enemy placements could be generated");
    }
  }

  // --- 8. Тексты data-map (метаданные, без байтов ROM). ---
  const texts = readDataMapTexts(dataMap).slice(0, limits.maxTexts);

  // --- 9. Сборка GameplayAsset. ---
  const gameplayEntities: Record<string, GameplayEntity> = {};
  for (const item of sortedEntities) {
    gameplayEntities[item.entity.id] = {
      ...item.entity,
      stats: { ...item.entity.stats },
    };
  }
  const gameplayTables = [...tableMap.values()]
    .sort((a, b) => a.table.id.localeCompare(b.table.id))
    .map((item) => item.table);
  const gameplayConstants: Record<string, number> = {};
  for (const name of [...constants.keys()].sort()) gameplayConstants[name] = constants.get(name)!.value;
  const gameplayEntryPoints = [...entryPointMap.values()]
    .sort((a, b) => a.entry.name.localeCompare(b.entry.name))
    .map((item) => item.entry);

  const finalVictoryPhrase = victoryCondition;
  const finalDefeatPhrase = defeatCondition;
  const gameplayDraft: GameplayAsset = {
    schemaVersion: 1,
    game,
    entities: gameplayEntities,
    initialState: {
      ...(options.level?.id !== undefined ? { level: options.level.id } : {}),
      entities: placements.map((item) => ({
        ...(item.placement.id !== undefined ? { id: item.placement.id } : {}),
        type: item.placement.type,
        x: item.placement.x,
        y: item.placement.y,
        stats: { ...item.placement.stats },
      })),
      variables: { ...variables },
    },
    rules: {
      player: playerType,
      ...(ruleFields.damageFormula !== undefined ? { damageFormula: ruleFields.damageFormula } : {}),
      victoryCondition: finalVictoryPhrase,
      defeatCondition: finalDefeatPhrase,
    },
    tables: gameplayTables,
    constants: gameplayConstants,
    entryPoints: gameplayEntryPoints,
    warnings: [],
  };

  // --- 10. Правила (структурированные, с evidence/confidence). ---
  const rules: GeneratedRule[] = [];

  for (const item of sortedEntities) {
    const entity = item.entity;
    const role = inferEntityRole(undefined, `${entity.id} ${entity.name ?? ""} ${entity.faction}`);
    const parameters: Record<string, string | number | boolean> = {
      faction: entity.faction,
      hp: entity.stats.hp ?? (entity.faction === "player" ? 1 : 0),
      damage: entity.stats.damage ?? entity.stats.contactDamage ?? 0,
      speed: entity.speed ?? 0,
      width: entity.width ?? 16,
      height: entity.height ?? 16,
      player: entity.id === playerType,
    };
    rules.push({
      id: `rule:entity:${entity.id}`,
      kind: "entity",
      subsystem:
        entity.id === playerType
          ? "movement"
          : entity.faction === "enemy"
            ? "ai"
            : role === "projectile"
              ? "combat"
              : "other",
      description: `${entity.faction} entity '${entity.id}' (${role})`,
      parameters,
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  }

  rules.push({
    id: "rule:player",
    kind: "player",
    subsystem: "input",
    description: `Player entity is '${playerType}'`,
    parameters: { entity: playerType, manual: ruleFields.player !== undefined },
    confidence: ruleFields.player !== undefined ? "high" : playerEntity.confidence,
    evidence: finalizeEvidence([
      ...(ruleFields.player !== undefined ? ruleMeta.get("rule:player")?.evidence ?? [] : []),
      ...playerEntity.evidence,
    ]),
  });

  rules.push({
    id: "rule:victory",
    kind: "victory",
    subsystem: "hud",
    description: clipText(`Victory condition: ${finalVictoryPhrase}`, 512),
    parameters: { condition: victoryKind, phrase: finalVictoryPhrase },
    confidence: ruleMeta.get("rule:victory")?.confidence ?? "medium",
    evidence: finalizeEvidence(ruleMeta.get("rule:victory")?.evidence ?? victoryEvidence),
  });

  const defeatParameters: Record<string, string | number | boolean> = {
    conditions: defeat.conditions.join(","),
    playerDead: defeat.conditions.includes("playerDead"),
    timeout: defeat.timeout,
  };
  if (effectiveMissionMs !== undefined) defeatParameters.missionMs = effectiveMissionMs;
  rules.push({
    id: "rule:defeat",
    kind: "defeat",
    subsystem: "hud",
    description: clipText(`Defeat conditions: ${finalDefeatPhrase}`, 512),
    parameters: defeatParameters,
    confidence: ruleMeta.get("rule:defeat")?.confidence ?? "medium",
    evidence: finalizeEvidence(ruleMeta.get("rule:defeat")?.evidence ?? defeatEvidence),
  });

  if (effectiveMissionMs !== undefined && effectiveMissionMs > 0) {
    rules.push({
      id: "rule:mission",
      kind: "mission",
      subsystem: "hud",
      description: `Mission time limit ${Math.round(effectiveMissionMs)} ms`,
      parameters: { missionMs: Math.round(effectiveMissionMs) },
      confidence: missionEvidence.length > 0 ? "medium" : "low",
      evidence: finalizeEvidence(missionEvidence.length > 0 ? missionEvidence : ["variables:missionMs"]),
    });
  }

  const playerPlacement = placements.find((item) => item.placement.type === playerType) ?? placements[0];
  const enemyPlacementCount = placements.filter(
    (item) => entities.get(item.placement.type)?.entity.faction === "enemy",
  ).length;
  rules.push({
    id: "rule:spawn",
    kind: "spawn",
    subsystem: "movement",
    description: `Spawn layout with ${placements.length} placement(s)`,
    parameters: {
      x: playerPlacement?.placement.x ?? spawnX,
      y: playerPlacement?.placement.y ?? spawnY,
      placements: placements.length,
      enemies: enemyPlacementCount,
      arenaWidth,
      arenaHeight,
    },
    confidence: manualPlacements !== null ? "high" : "low",
    evidence: finalizeEvidence(
      placements.flatMap((item) => item.evidence).slice(0, 12).length > 0
        ? placements.flatMap((item) => item.evidence)
        : ["heuristic:spawn"],
    ),
  });

  if (lifted) {
    const bySubsystem = new Map<string, LiftedFunction[]>();
    for (const fn of lifted.functions) {
      const list = bySubsystem.get(fn.subsystem) ?? [];
      list.push(fn);
      bySubsystem.set(fn.subsystem, list);
    }
    for (const subsystem of SUBSYSTEM_ORDER) {
      const functions = bySubsystem.get(subsystem);
      if (!functions || functions.length === 0) continue;
      const confidences = functions.map((fn) => fn.subsystemConfidence);
      const confidence =
        confidences.every((value) => value === "high")
          ? "high"
          : confidences.some((value) => value === "high" || value === "medium")
            ? "medium"
            : "low";
      rules.push({
        id: `rule:subsystem:${subsystem}`,
        kind: "subsystem",
        subsystem,
        description: `Detected '${subsystem}' subsystem with ${functions.length} function(s)`,
        parameters: {
          functions: functions.length,
          annotated: functions.filter((fn) => fn.annotations.length > 0).length,
          calls: functions.reduce((sum, fn) => sum + fn.calls.length, 0),
        },
        confidence,
        evidence: finalizeEvidence([
          `lifted:subsystem:${subsystem}`,
          ...(lifted.subsystems.find((item) => item.id === subsystem)?.evidence ?? []),
        ]),
      });
    }
  }

  // --- 11. Данные (зеркало gameplay + тексты data-map) с evidence. ---
  const data: GeneratedDataItem[] = [];
  for (const item of sortedEntities) {
    const entity = item.entity;
    data.push({
      id: `data:entity:${entity.id}`,
      kind: "entity",
      name: entity.id,
      details: patchDetails("entity", {
        ...entity.stats,
        faction: entity.faction,
        sprite: entity.sprite ?? "",
        name: entity.name ?? entity.id,
      }),
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  }
  const placementIds = new Set<string>();
  placements.forEach((item, index) => {
    const rawId = item.placement.id ?? `${item.placement.type}_${index + 1}`;
    const id = uniqueName(safeKey(rawId, `placement_${index + 1}`), placementIds, 64);
    data.push({
      id: `data:placement:${id}`,
      kind: "placement",
      name: id,
      details: patchDetails("placement", {
        type: item.placement.type,
        x: item.placement.x,
        y: item.placement.y,
        ...item.placement.stats,
      }),
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  });
  for (const table of gameplayTables) {
    const item = tableMap.get(table.id)!;
    data.push({
      id: `data:table:${table.id}`,
      kind: "table",
      name: table.id,
      address: table.address,
      details: patchDetails("table", {
        address: table.address,
        entrySize: table.entrySize,
        count: table.count,
        fields: table.fields.length,
      }),
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  }
  const constantDataNames = new Set<string>();
  for (const name of Object.keys(gameplayConstants).sort()) {
    const item = constants.get(name)!;
    const dataName = uniqueName(safeKey(name, "constant"), constantDataNames, 64);
    data.push({
      id: `data:constant:${dataName}`,
      kind: "constant",
      name: dataName,
      details: patchDetails("constant", { value: gameplayConstants[name]! }),
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  }
  const entryDataNames = new Set<string>();
  for (const item of [...entryPointMap.values()].sort((a, b) => a.entry.name.localeCompare(b.entry.name))) {
    const dataName = uniqueName(safeKey(item.entry.name, "entry"), entryDataNames, 64);
    data.push({
      id: `data:entry-point:${dataName}`,
      kind: "entry-point",
      name: dataName,
      ...(item.entry.address !== undefined ? { address: (() => {
        const parsed = parseAddress(item.entry.address);
        return parsed !== undefined ? hex6(parsed) : undefined;
      })() } : {}),
      details: patchDetails("entry-point", {
        function: item.entry.function ?? "",
        address: item.entry.address ?? "",
        description: item.entry.description ?? "",
      }),
      confidence: item.confidence,
      evidence: finalizeEvidence(item.evidence),
    });
  }
  for (const text of texts) {
    data.push({
      id: `data:text:${text.id}`,
      kind: "text",
      name: text.name,
      address: hex6(text.address),
      details: patchDetails("text", {
        text: text.text.slice(0, 120),
        byteLength: text.byteLength,
        address: hex6(text.address),
      }),
      confidence: text.confidence,
      evidence: finalizeEvidence(text.evidence),
    });
  }

  // Убираем возможные undefined address у entry-point (schema optional).
  for (const item of data) {
    if (item.address === undefined) {
      delete (item as { address?: string }).address;
    }
  }

  gameplayDraft.warnings = [...warnings];
  let gameplay: GameplayAsset;
  try {
    const validated = validateGameplayAsset(gameplayDraft);
    const gameplayHash = computeGameplayAssetHash(validated);
    gameplay = validateGameplayAsset({
      ...validated,
      provenance: {
        format: "generated-rules",
        generatorVersion: GENERATED_RULES_GENERATOR_VERSION,
        gameplayHash,
      },
    });
  } catch (error) {
    throw new GeneratedRulesError(
      `generated gameplay is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const sources: GeneratedRulesSources = {
    codeMap: { provided: codeMapExplicit, functions: codeMap.functions.length },
    dataMap: {
      provided: dataMapExplicit,
      tables: Array.isArray(dataMap.tables) ? dataMap.tables.length : 0,
      texts: Array.isArray(dataMap.texts) ? dataMap.texts.length : 0,
      rules: Array.isArray(dataMap.rules) ? dataMap.rules.length : 0,
    },
    markup: {
      provided: markup.provided,
      entities: markup.entities.length,
      functions: markup.functions.length,
      bindings: markup.bindings.length,
    },
    lifted: {
      provided: lifted !== null,
      functions: lifted?.functions.length ?? 0,
      subsystems: lifted?.subsystems.length ?? 0,
    },
    config: {
      provided: isRecord(options.config),
      entities: configEntitiesApplied,
      tables: configTablesApplied,
      constants: configConstantsApplied,
      entryPoints: configEntryPointsApplied,
    },
    manualGameplay: {
      provided: manualGameplayProvided,
      entities: gameplayEntitiesApplied,
      placements: gameplayPlacementsApplied,
      tables: gameplayTablesApplied,
      entryPoints: gameplayEntryPointsApplied,
    },
  };

  const confidenceCounts: Record<GeneratedRulesConfidence, number> = { high: 0, medium: 0, low: 0 };
  for (const item of [...rules, ...data]) confidenceCounts[item.confidence]++;

  const draft: Omit<GeneratedRulesReport, "contentHash"> = {
    schemaVersion: GENERATED_RULES_SCHEMA_VERSION,
    format: GENERATED_RULES_FORMAT,
    generator: GENERATED_RULES_GENERATOR,
    generatorVersion: GENERATED_RULES_GENERATOR_VERSION,
    game,
    rom: { size: rom.length, sha256: romSha },
    sources,
    rules,
    data,
    gameplay,
    summary: {
      rules: rules.length,
      data: data.length,
      entities: Object.keys(gameplay.entities).length,
      placements: gameplay.initialState.entities.length,
      tables: gameplay.tables.length,
      constants: Object.keys(gameplay.constants).length,
      entryPoints: gameplay.entryPoints.length,
      texts: texts.length,
      highConfidence: confidenceCounts.high,
      mediumConfidence: confidenceCounts.medium,
      lowConfidence: confidenceCounts.low,
      warnings: warnings.length,
    },
    warnings,
  };
  const report: GeneratedRulesReport = {
    ...draft,
    contentHash: computeGeneratedRulesHash(draft),
  };
  return parseGeneratedRules(report);
}

export function stringifyGeneratedRulesReport(report: GeneratedRulesReport): string {
  return stringifyGeneratedRules(report);
}
