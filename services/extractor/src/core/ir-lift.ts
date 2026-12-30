// Этап 14.1: детерминированная автоаннотация и подъём M68k IR в читаемый TS
// по подсистемам (`lifted-program` v1). LLM не используется: имена/роли/подсистемы
// выводятся из конфига, разметки, code-map и статических признаков IR (порты, RAM, вызовы).

import {
  LIFTED_PROGRAM_FORMAT,
  LIFTED_PROGRAM_GENERATOR,
  LIFTED_PROGRAM_GENERATOR_VERSION,
  LIFTED_PROGRAM_SCHEMA_VERSION,
  LIFTED_SUBSYSTEMS,
  LIFTED_SUBSYSTEM_TITLES,
  computeLiftedProgramHash,
  parseLiftedProgram,
  type LiftedAnnotation,
  type LiftedAnnotationKind,
  type LiftedCall,
  type LiftedConfidence,
  type LiftedFunction,
  type LiftedProgram,
  type LiftedSubsystemId,
} from "@ai-gen-reverser/contracts/lifted-program.js";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import type { M68kIrEa, M68kIrInstruction } from "./m68k-ir.js";
import { resolveIrStaticJumpTarget } from "./m68k-ir.js";
import {
  parseM68kLinkedProgram,
  linkM68kProgram,
  type M68kLinkedFunction,
  type M68kLinkedProgram,
  type M68kLinkProgramOptions,
} from "./m68k-linked-program.js";
import {
  LIFT_RUNTIME_FILE,
  buildLiftedTypeScriptFiles,
  subsystemFileName,
  type LiftTsFunctionInput,
} from "./ir-lift-ts.js";

export {
  LIFTED_PROGRAM_FORMAT,
  LIFTED_PROGRAM_GENERATOR,
  LIFTED_PROGRAM_GENERATOR_VERSION,
  LIFTED_PROGRAM_SCHEMA_VERSION,
  computeLiftedProgramHash,
  parseLiftedProgram,
};
export {
  LIFT_RUNTIME_FILE,
  subsystemFileName,
} from "./ir-lift-ts.js";
export type { LiftedProgram };

export const LIFTED_PROGRAM_DEFAULT_MAX_FUNCTIONS = 1024;

export interface LiftM68kProgramOptions {
  /** Идентификатор игры (для отчёта); не влияет на ROM-поля. */
  game?: string;
  /** Готовый GameConfig (knownAddresses/logic.functions/data/gameplay). */
  config?: unknown;
  /** Извлечённый gameplay.json. */
  gameplay?: unknown;
  /** Отчёт `mutability-markup` v1 или BasePack.markup (функции/привязки/события). */
  markup?: unknown;
  /** Отчёт `code-map` v1 (имена-кандидаты функций). */
  codeMap?: unknown;
  /** Готовая связанная программа; иначе ROM линкуется. */
  linked?: M68kLinkedProgram;
  /** Опции линковки ROM. */
  linkOptions?: M68kLinkProgramOptions;
  /** Максимум функций в отчёте (по умолчанию все, до 1024 в linkOptions). */
  maxFunctions?: number;
}

interface FunctionNameSource {
  name: string;
  description?: string;
  evidence: string[];
  source: "markup" | "config" | "codeMap" | "linker";
}

interface DisplayNameSource extends FunctionNameSource {
  originalName: string;
}

interface MemoryBindingInfo {
  address: number;
  endAddress: number;
  role: string;
  name?: string;
  description?: string;
  evidence: string[];
}

interface EventInfo {
  id: string;
  kind: string;
  targetId?: string;
  address?: number;
}

interface NormalizedInputs {
  functionNames: Map<number, FunctionNameSource>;
  bindings: MemoryBindingInfo[];
  events: EventInfo[];
  hasConfig: boolean;
  hasGameplay: boolean;
  hasMarkup: boolean;
  hasCodeMap: boolean;
}

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{1,8}$/;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_WORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
  "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import", "in",
  "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "let", "static", "implements", "interface",
  "package", "private", "protected", "public", "await",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAddress(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (HEX_ADDRESS_RE.test(trimmed)) {
      const parsed = Number.parseInt(trimmed.slice(2), 16);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff) return parsed;
    } else if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff) return parsed;
    }
  }
  return undefined;
}

export function hexAddress6(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

function hexLower(value: number): string {
  return `0x${(value >>> 0).toString(16)}`;
}

function slugToIdentifier(raw: string, fallback: string): string {
  let name = raw.trim().replace(/[^A-Za-z0-9_$]+/g, "_").replace(/^_+|_+$/g, "");
  if (name.length === 0) name = fallback;
  if (/^[0-9]/.test(name)) name = `_${name}`;
  if (RESERVED_WORDS.has(name)) name = `${name}_fn`;
  if (!IDENTIFIER_RE.test(name)) name = fallback;
  return name.slice(0, 96);
}

function inferRoleFromName(name: string): string {
  const lower = name.toLowerCase();
  if (/input|controller|joy|pad|button/.test(lower)) return "input";
  if (/camera|scroll|player|pos|vel|move/.test(lower)) return "player";
  if (/hp|health|damage|life/.test(lower)) return "hp";
  if (/score|points/.test(lower)) return "score";
  if (/timer|time/.test(lower)) return "timer";
  if (/inventory|item|slot/.test(lower)) return "inventory";
  return "state";
}

function readNameSources(
  markup: unknown,
  config: unknown,
  gameplay: unknown,
  codeMap: unknown,
): NormalizedInputs {
  const functionNames = new Map<number, FunctionNameSource>();
  const bindings: MemoryBindingInfo[] = [];
  const events: EventInfo[] = [];
  let hasConfig = false;
  let hasGameplay = false;
  let hasMarkup = false;
  let hasCodeMap = false;

  const addName = (address: number, source: FunctionNameSource): void => {
    const existing = functionNames.get(address);
    if (!existing) {
      functionNames.set(address, source);
      return;
    }
    // Приоритет: markup > config > code-map > линкер; пустые поля дополняются.
    const rank = { markup: 3, config: 2, codeMap: 1, linker: 0 } as const;
    if (rank[source.source] > rank[existing.source]) {
      functionNames.set(address, {
        ...source,
        description: source.description ?? existing.description,
        evidence: [...new Set([...source.evidence, ...existing.evidence])],
      });
      return;
    }
    if (rank[source.source] === rank[existing.source] && existing.name.startsWith("sub_") && !source.name.startsWith("sub_")) {
      functionNames.set(address, {
        ...source,
        description: source.description ?? existing.description,
        evidence: [...new Set([...source.evidence, ...existing.evidence])],
      });
      return;
    }
    existing.description = existing.description ?? source.description;
    for (const evidence of source.evidence) {
      if (!existing.evidence.includes(evidence)) existing.evidence.push(evidence);
    }
  };

  const addBinding = (binding: MemoryBindingInfo): void => {
    const duplicate = bindings.find(
      (candidate) =>
        candidate.address === binding.address &&
        candidate.endAddress === binding.endAddress &&
        candidate.role === binding.role &&
        candidate.name === binding.name,
    );
    if (duplicate) {
      for (const evidence of binding.evidence) {
        if (!duplicate.evidence.includes(evidence)) duplicate.evidence.push(evidence);
      }
      return;
    }
    bindings.push(binding);
  };

  if (isRecord(config)) {
    hasConfig = true;
    if (isRecord(config.knownAddresses)) {
      for (const key of Object.keys(config.knownAddresses).sort()) {
        const address = parseAddress(config.knownAddresses[key]);
        if (address === undefined) continue;
        addBinding({
          address,
          endAddress: address + 1,
          role: inferRoleFromName(key),
          name: key,
          description: `Named address '${key}' from game config`,
          evidence: [`config:knownAddresses.${key}`],
        });
      }
    }
    const logic = isRecord(config.logic) ? config.logic : undefined;
    if (logic && isRecord(logic.functions)) {
      for (const key of Object.keys(logic.functions).sort()) {
        const entry = logic.functions[key];
        const address = isRecord(entry) ? parseAddress(entry.address) : undefined;
        if (address === undefined || !isRecord(entry)) continue;
        addName(address, {
          name: key,
          description: typeof entry.description === "string" ? entry.description : undefined,
          evidence: [`config:logic.functions.${key}`],
          source: "config",
        });
      }
    }
    const data = logic && isRecord(logic.data) ? logic.data : undefined;
    if (data && isRecord(data.tables)) {
      for (const key of Object.keys(data.tables).sort()) {
        const table = data.tables[key];
        if (!isRecord(table)) continue;
        const address = parseAddress(table.address);
        if (address === undefined) continue;
        const count = typeof table.count === "number" && table.count > 0 ? table.count : 1;
        const entrySize = typeof table.entrySize === "number" && table.entrySize > 0 ? table.entrySize : 1;
        addBinding({
          address,
          endAddress: Math.min(0xffffff, address + count * entrySize),
          role: inferRoleFromName(key),
          name: key,
          description: `Data table '${key}' from game config`,
          evidence: [`config:logic.data.tables.${key}`],
        });
      }
    }
    if (data && isRecord(data.constants)) {
      for (const key of Object.keys(data.constants).sort()) {
        const address = parseAddress(data.constants[key]);
        if (address === undefined) continue;
        addBinding({
          address,
          endAddress: address + 1,
          role: inferRoleFromName(key),
          name: key,
          description: `Constant '${key}' from game config`,
          evidence: [`config:logic.data.constants.${key}`],
        });
      }
    }
  }

  if (isRecord(gameplay)) {
    hasGameplay = true;
    // gameplay.json может не содержать адресов, но таблицы/сущности дают имена ролей,
    // если встретятся адресные поля (tables[].address).
    if (Array.isArray(gameplay.tables)) {
      gameplay.tables.forEach((table, index) => {
        if (!isRecord(table)) return;
        const address = parseAddress(table.address);
        if (address === undefined) return;
        const entrySize = typeof table.entrySize === "number" && table.entrySize > 0 ? table.entrySize : 1;
        const count = typeof table.count === "number" && table.count > 0 ? table.count : 1;
        const name = typeof table.id === "string" && table.id.trim().length > 0 ? table.id.trim() : `table_${index}`;
        addBinding({
          address,
          endAddress: Math.min(0xffffff, address + entrySize * count),
          role: inferRoleFromName(name),
          name,
          evidence: [`gameplay:tables[${index}]`],
        });
      });
    }
  }

  if (isRecord(markup)) {
    const root = isRecord(markup.markup) ? markup.markup : markup;
    hasMarkup = true;
    if (Array.isArray(root.functions)) {
      root.functions.forEach((fn, index) => {
        if (!isRecord(fn)) return;
        const address = parseAddress(fn.address);
        if (address === undefined) return;
        const name =
          typeof fn.name === "string" && fn.name.trim().length > 0
            ? fn.name.trim()
            : typeof fn.key === "string" && fn.key.trim().length > 0
              ? fn.key.trim()
              : undefined;
        if (!name) return;
        addName(address, {
          name,
          description: typeof fn.description === "string" ? fn.description : undefined,
          evidence: Array.isArray(fn.evidence)
            ? fn.evidence.filter((item): item is string => typeof item === "string")
            : [`markup:functions[${index}]`],
          source: "markup",
        });
      });
    }
    if (Array.isArray(root.bindings)) {
      root.bindings.forEach((binding, index) => {
        if (!isRecord(binding)) return;
        const address = parseAddress(binding.address);
        if (address === undefined) return;
        const endAddress =
          parseAddress(binding.endAddress) ??
          (typeof binding.sizeBytes === "number" && binding.sizeBytes > 0
            ? Math.min(0xffffff, address + binding.sizeBytes)
            : address + 1);
        const name = typeof binding.name === "string" ? binding.name.trim() : undefined;
        const role =
          typeof binding.role === "string" && binding.role.length > 0
            ? binding.role
            : inferRoleFromName(name ?? "");
        addBinding({
          address,
          endAddress: Math.max(address + 1, endAddress),
          role,
          name,
          description: typeof binding.description === "string" ? binding.description : undefined,
          evidence: Array.isArray(binding.evidence)
            ? binding.evidence.filter((item): item is string => typeof item === "string")
            : [`markup:bindings[${index}]`],
        });
      });
    }
    if (Array.isArray(root.events)) {
      root.events.forEach((event, index) => {
        if (!isRecord(event)) return;
        events.push({
          id: typeof event.id === "string" ? event.id : `event:${index}`,
          kind: typeof event.kind === "string" ? event.kind : "other",
          targetId: typeof event.targetId === "string" ? event.targetId : undefined,
          address: parseAddress(event.address),
        });
      });
    }
  }

  if (isRecord(codeMap) && Array.isArray(codeMap.functions)) {
    hasCodeMap = true;
    codeMap.functions.forEach((fn, index) => {
      if (!isRecord(fn)) return;
      const address = parseAddress(fn.hexAddress) ?? parseAddress(fn.address);
      if (address === undefined) return;
      let chosen: string | undefined;
      if (Array.isArray(fn.nameCandidates)) {
        const ranked = fn.nameCandidates
          .filter((candidate): candidate is Record<string, unknown> => isRecord(candidate))
          .map((candidate, candidateIndex) => ({
            name: typeof candidate.name === "string" ? candidate.name : "",
            confidence: candidate.confidence === "high" ? 3 : candidate.confidence === "medium" ? 2 : 1,
            candidateIndex,
          }))
          .filter((candidate) => candidate.name.length > 0)
          .sort((a, b) => b.confidence - a.confidence || a.candidateIndex - b.candidateIndex);
        if (ranked.length > 0) chosen = ranked[0].name;
      }
      if (!chosen && typeof fn.key === "string") chosen = fn.key;
      if (!chosen) return;
      addName(address, {
        name: chosen,
        evidence: [`code-map:functions[${index}]`],
        source: "codeMap",
      });
    });
  }

  return { functionNames, bindings, events, hasConfig, hasGameplay, hasMarkup, hasCodeMap };
}

interface AddressMention {
  address: number;
  region: "port" | "ram" | "rom" | "data" | "io" | "other";
  label: string;
  subsystem?: LiftedSubsystemId;
  strong: boolean;
  evidence: string;
}

const WORK_RAM_MIRROR_START = 0xe00000;
const WORK_RAM_START = 0xff0000;

function classifyAbsoluteAddress(
  address: number,
  romSize: number,
  bindings: MemoryBindingInfo[],
  dataSegments: Array<{ startAddress: number; endAddress: number }>,
): AddressMention | null {
  const a = address & 0xffffff;
  if (a >= 0xa10000 && a <= 0xa1001f) {
    let label = `controllerPort_${a.toString(16)}`;
    if (a === 0xa10003) label = "controller1Data";
    else if (a === 0xa10005) label = "controller2Data";
    else if (a === 0xa10007) label = "controller3Data";
    return {
      address: a,
      region: "port",
      label,
      subsystem: "input",
      strong: true,
      evidence: `accesses controller port ${label} (${hexAddress6(a)})`,
    };
  }
  if (a >= 0xc00000 && a <= 0xc0001f) {
    let label = "vdpHvCounter";
    if (a <= 0xc00003) label = "vdpData";
    else if (a <= 0xc00007) label = "vdpControlStatus";
    return {
      address: a,
      region: "port",
      label,
      subsystem: "video",
      strong: true,
      evidence: `accesses VDP port ${label} (${hexAddress6(a)})`,
    };
  }
  if (a >= 0xa04000 && a <= 0xa04003) {
    return {
      address: a,
      region: "port",
      label: "ym2612",
      subsystem: "audio",
      strong: true,
      evidence: `accesses YM2612 port (${hexAddress6(a)})`,
    };
  }
  if (a === 0x4000 || a === 0x4001 || a === 0x4002 || a === 0x4003) {
    return {
      address: a,
      region: "port",
      label: "ym2612-z80",
      subsystem: "audio",
      strong: true,
      evidence: `accesses Z80-window YM2612 port (${hexAddress6(a)})`,
    };
  }
  if (a === 0x7f11) {
    return {
      address: a,
      region: "port",
      label: "psg-z80",
      subsystem: "audio",
      strong: true,
      evidence: `accesses PSG port (0x7F11)`,
    };
  }
  if (a >= 0xa00000 && a <= 0xa01fff) {
    return {
      address: a,
      region: "io",
      label: "z80Ram",
      subsystem: "audio",
      strong: false,
      evidence: `accesses Z80 RAM window (${hexAddress6(a)})`,
    };
  }
  if (a === 0xa06000 || a === 0xa06001) {
    return {
      address: a,
      region: "io",
      label: "z80Bank",
      subsystem: "audio",
      strong: false,
      evidence: `accesses Z80 bank register (${hexAddress6(a)})`,
    };
  }
  if (a === 0xa11100 || a === 0xa11200) {
    return {
      address: a,
      region: "io",
      label: a === 0xa11100 ? "z80BusRequest" : "z80Reset",
      subsystem: "audio",
      strong: false,
      evidence: `accesses Z80 control register (${hexAddress6(a)})`,
    };
  }
  if (a >= WORK_RAM_MIRROR_START) {
    const normalized = a >= WORK_RAM_START ? a : (0xff0000 | (a & 0xffff));
    const binding = bindings.find(
      (candidate) => normalized >= candidate.address && normalized < candidate.endAddress,
    );
    if (binding) {
      const roleSubsystem = roleToSubsystem(binding.role);
      const label = binding.name ? `memory ${binding.role}:${binding.name}` : `memory ${binding.role}`;
      return {
        address: a,
        region: "ram",
        label,
        subsystem: roleSubsystem,
        strong: roleSubsystem !== undefined,
        evidence: `accesses RAM ${hexAddress6(a)} (${binding.role}${binding.name ? `, ${binding.name}` : ""})`,
      };
    }
    return {
      address: a,
      region: "ram",
      label: "workRam",
      strong: false,
      evidence: `accesses work RAM ${hexAddress6(a)}`,
    };
  }
  if (a >= 0xa00000 && a <= 0xc0ffff) {
    return {
      address: a,
      region: "io",
      label: "io",
      strong: false,
      evidence: `accesses I/O ${hexAddress6(a)}`,
    };
  }
  if (a >= 0x200 && a < romSize) {
    const segment = dataSegments.find((item) => a >= item.startAddress && a < item.endAddress);
    if (segment) {
      return {
        address: a,
        region: "data",
        label: `dataSegment ${hexAddress6(segment.startAddress)}..${hexAddress6(segment.endAddress - 1)}`,
        strong: false,
        evidence: `references data segment ${hexAddress6(segment.startAddress)}..${hexAddress6(segment.endAddress - 1)}`,
      };
    }
    return {
      address: a,
      region: "rom",
      label: "rom",
      strong: false,
      evidence: `references ROM ${hexAddress6(a)}`,
    };
  }
  return null;
}

function roleToSubsystem(role: string): LiftedSubsystemId | undefined {
  switch (role) {
    case "input":
      return "input";
    case "player":
    case "camera":
      return "movement";
    case "hp":
      return "combat";
    case "score":
    case "timer":
      return "hud";
    case "inventory":
      return "menu";
    default:
      return undefined;
  }
}

function eaAddress(ea: M68kIrEa): number | null {
  switch (ea.kind) {
    case "absl":
      return ea.address & 0xffffff;
    case "absw":
      return ea.displacement & 0xffff;
    case "pcdisp":
      return (ea.pcBase + ea.displacement) & 0xffffff;
    default:
      return null;
  }
}

function instructionEas(inst: M68kIrInstruction): M68kIrEa[] {
  switch (inst.kind) {
    case "move":
    case "alu":
      return [inst.src, inst.dst];
    case "addressAlu":
    case "mul":
    case "div":
    case "chk":
    case "lea":
    case "pea":
    case "moveToCcr":
    case "moveToSr":
      return [inst.src];
    case "moveFromSr":
    case "nbcd":
    case "unary":
    case "shift":
    case "bit":
    case "scc":
      return [inst.dst];
    case "movem":
      return [inst.ea];
    default:
      return [];
  }
}

function instructionImmediateValues(inst: M68kIrInstruction): number[] {
  const values: number[] = [];
  for (const ea of instructionEas(inst)) {
    if (ea.kind === "imm") values.push(ea.value & 0xffffffff);
  }
  if (inst.kind === "moveq") values.push(inst.immediate & 0xffffffff);
  if (inst.kind === "logicToStatus") values.push(inst.immediate & 0xffff);
  if (inst.kind === "bit" && !inst.dynamic && inst.bit !== undefined) values.push(inst.bit);
  if (inst.kind === "shift" && inst.countKind === "immediate") values.push(inst.count);
  return values;
}

function subsystemScoresFromName(text: string): Array<{ subsystem: LiftedSubsystemId; score: number; evidence: string }> {
  const lower = text.toLowerCase();
  const patterns: Array<[LiftedSubsystemId, RegExp, string]> = [
    ["input", /input|controller|joypad|joystick|gamepad|readpad|readctrl|button/, "read/input"],
    ["movement", /movement|move|position|velocity|physics|collision|collide|scroll|camera|walk|gravity|player/, "movement"],
    ["ai", /(^|[^a-z])ai([^a-z]|$)|enemy|behaviou?r|think|target|pathfind|npc|pattern|strategy/, "AI"],
    ["combat", /combat|attack|damage|health|(^|[^a-z])hp([^a-z]|$)|weapon|bullet|projectile|shoot|explode|fight|kill|defeat|battle/, "combat"],
    ["hud", /hud|score|lives|status|overlay|display|drawtext|rendertext|(^|[^a-z])ui([^a-z]|$)/, "HUD"],
    ["menu", /menu|title|pause|select|option|intro|logo|credits/, "menu"],
    ["map", /map|level|stage|tilemap|terrain|mission|room|world/, "map"],
    ["audio", /audio|sound|music|sfx|vgm|ym2612|psg|pcm|dac|song/, "audio"],
    ["video", /vdp|video|render|draw|sprite|palette|cram|vram|dma|tile|graphics|gfx|plane/, "video"],
    ["system", /init|boot|reset|start|main|loop|wait|vblank|hblank|interrupt|irq|stack|memory|copy|clear|memset|memcpy|handler|vector|exception/, "system"],
  ];
  const out: Array<{ subsystem: LiftedSubsystemId; score: number; evidence: string }> = [];
  for (const [subsystem, regex, label] of patterns) {
    if (regex.test(lower)) out.push({ subsystem, score: 3, evidence: `name/description matches ${label} keywords` });
  }
  return out;
}

function isLikelyAddressImmediate(value: number, bindings: MemoryBindingInfo[], romSize: number): boolean {
  if (value >= 0xa00000 && value <= 0xa1ffff) return true;
  if (value >= 0xc00000 && value <= 0xc0001f) return true;
  if (value >= WORK_RAM_MIRROR_START && value <= 0xffffff) return true;
  if (value >= 0x200 && value < romSize && bindings.some((b) => value >= b.address && value < b.endAddress)) {
    return true;
  }
  return false;
}

export function liftM68kProgram(
  rom: Uint8Array,
  options: LiftM68kProgramOptions = {},
): LiftedProgram {
  if (!(rom instanceof Uint8Array)) throw new Error("rom must be a Uint8Array");
  const linked =
    options.linked !== undefined
      ? parseM68kLinkedProgram(options.linked)
      : linkM68kProgram(rom, options.linkOptions ?? {});
  const inputs = readNameSources(options.markup, options.config, options.gameplay, options.codeMap);
  const warnings: string[] = [];
  const maxFunctions =
    options.maxFunctions !== undefined ? Math.max(1, Math.floor(options.maxFunctions)) : linked.functions.length;

  const sortedFunctions = [...linked.functions].sort((a, b) => a.entryAddress - b.entryAddress);
  const selectedFunctions = sortedFunctions.slice(0, maxFunctions);
  if (selectedFunctions.length < sortedFunctions.length) {
    warnings.push(`maxFunctions limit: ${sortedFunctions.length - selectedFunctions.length} function(s) omitted`);
  }

  // Карта адрес -> функция только среди попавших в отчёт функций: ссылки не должны
  // указывать на функции, отброшенные лимитом maxFunctions.
  const exactFunctionByAddress = new Map<number, M68kLinkedFunction>();
  for (const fn of selectedFunctions) exactFunctionByAddress.set(fn.entryAddress, fn);
  const resolveFunction = (address: number): M68kLinkedFunction | null => {
    const target = address & 0xffffff;
    const exact = exactFunctionByAddress.get(target);
    if (exact) return exact;
    let best: M68kLinkedFunction | null = null;
    let bestSpan = Number.POSITIVE_INFINITY;
    for (const fn of selectedFunctions) {
      if (target >= fn.entryAddress && target < fn.endAddress) {
        const span = fn.endAddress - fn.entryAddress;
        if (span < bestSpan) {
          best = fn;
          bestSpan = span;
        }
      }
    }
    return best;
  };

  // Выбор читаемых имён (уникальных в рамках отчёта).
  const usedNames = new Set<string>();
  const displayNames = new Map<number, DisplayNameSource>();
  for (const fn of selectedFunctions) {
    const fromInputs = inputs.functionNames.get(fn.entryAddress);
    const rawName = fromInputs?.name ?? fn.name;
    let candidate = slugToIdentifier(rawName, `sub_${fn.entryAddress.toString(16).padStart(4, "0")}`);
    if (usedNames.has(candidate)) {
      let suffix = 2;
      while (usedNames.has(`${candidate}_${suffix}`)) suffix++;
      candidate = `${candidate}_${suffix}`;
    }
    usedNames.add(candidate);
    displayNames.set(fn.entryAddress, {
      name: candidate,
      originalName: rawName.slice(0, 128),
      description: fromInputs?.description,
      evidence: fromInputs?.evidence ?? [],
      source: fromInputs?.source ?? "linker",
    });
  }

  // Предварительный проход: извлечение ссылок/вызовов по каждой функции.
  interface PreLift {
    linked: M68kLinkedFunction;
    id: string;
    name: string;
    annotations: LiftedAnnotation[];
    calls: LiftedCall[];
    mentions: AddressMention[];
    scores: Map<LiftedSubsystemId, number>;
    evidence: Map<LiftedSubsystemId, string[]>;
  }
  const preLifts: PreLift[] = [];

  for (const fn of selectedFunctions) {
    const id = `function:${hexAddress6(fn.entryAddress)}`;
    const nameInfo = displayNames.get(fn.entryAddress)!;
    const annotations: LiftedAnnotation[] = [];
    const mentions: AddressMention[] = [];
    const calls: LiftedCall[] = [];
    const seenKeys = new Set<string>();
    const addAnnotation = (
      address: number,
      kind: LiftedAnnotationKind,
      text: string,
      evidence?: string[],
    ): void => {
      const key = `${address}|${kind}|${text}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      annotations.push({
        address,
        hexAddress: hexAddress6(address),
        kind,
        text,
        ...(evidence && evidence.length > 0 ? { evidence } : {}),
      });
    };

    for (const inst of fn.instructions) {
      const mentionsForInst: AddressMention[] = [];
      const addMention = (mention: AddressMention | null): void => {
        if (!mention) return;
        const existing = mentionsForInst.find(
          (candidate) => candidate.address === mention.address && candidate.label === mention.label,
        );
        if (!existing) mentionsForInst.push(mention);
      };
      for (const ea of instructionEas(inst)) {
        const address = eaAddress(ea);
        if (address !== null) {
          addMention(
            classifyAbsoluteAddress(address, rom.length, inputs.bindings, linked.dataSegments),
          );
        }
      }
      for (const value of instructionImmediateValues(inst)) {
        const masked = value & 0xffffff;
        if (isLikelyAddressImmediate(masked, inputs.bindings, rom.length)) {
          addMention(
            classifyAbsoluteAddress(masked, rom.length, inputs.bindings, linked.dataSegments),
          );
        }
      }
      for (const mention of mentionsForInst) {
        if (!mentions.some((existing) => existing.address === mention.address && existing.label === mention.label)) {
          mentions.push(mention);
        }
        if (mention.region === "port") {
          addAnnotation(inst.address, "port", `${mention.label} (${hexAddress6(mention.address)})`, [mention.evidence]);
        } else if (mention.region === "io") {
          addAnnotation(inst.address, "port", mention.label, [mention.evidence]);
        } else if (mention.region === "ram") {
          addAnnotation(inst.address, "memory", mention.label, [mention.evidence]);
        } else if (mention.region === "data" || mention.region === "rom") {
          addAnnotation(inst.address, "data", mention.label, [mention.evidence]);
        }
      }

      // CFG-блоки вне диапазона [entryAddress, endAddress) (например, общий хвост,
      // достижимый переходом назад) не входят в контракт calls — их адреса
      // инструкций валидатор lifted-program требует внутри диапазона функции.
      const inFunctionRange = inst.address >= fn.entryAddress && inst.address < fn.endAddress;
      if (inst.kind === "branch" && inst.condition === 1) {
        if (inFunctionRange) {
          const target = resolveFunction(inst.target);
          const call: LiftedCall = {
            instructionAddress: inst.address,
            targetAddress: inst.target & 0xffffff,
            targetId: target ? `function:${hexAddress6(target.entryAddress)}` : null,
            targetName: target ? displayNames.get(target.entryAddress)?.name ?? null : null,
            kind: "call",
          };
          calls.push(call);
          addAnnotation(
            inst.address,
            "call",
            target
              ? `calls ${call.targetName} (${hexAddress6(inst.target)})`
              : `calls ${hexAddress6(inst.target)} (unresolved)`,
          );
        }
      } else if (inst.kind === "jump") {
        const staticTarget = resolveIrStaticJumpTarget(inst);
        // Динамический переход (jmp (a4), jmp nn(pc) без статической цели) — indirect,
        // независимо от isCall: контракт indirect требует null targetAddress.
        const kind: LiftedCall["kind"] =
          staticTarget === null ? "indirect" : inst.isCall ? "call" : "tail";
        if (inFunctionRange) {
          const target = staticTarget !== null ? resolveFunction(staticTarget) : null;
          const targetAddress = staticTarget === null ? null : staticTarget & 0xffffff;
          const call: LiftedCall = {
            instructionAddress: inst.address,
            targetAddress,
            targetId: target ? `function:${hexAddress6(target.entryAddress)}` : null,
            targetName: target ? displayNames.get(target.entryAddress)?.name ?? null : null,
            kind,
          };
          calls.push(call);
          if (kind === "indirect") {
            addAnnotation(inst.address, "call", `${inst.isCall ? "calls" : "jumps"} indirectly (${inst.text})`);
          } else if (target && target.entryAddress !== fn.entryAddress) {
            addAnnotation(
              inst.address,
              "call",
              `${inst.isCall ? "calls" : "tail-jumps"} ${call.targetName} (${hexAddress6(staticTarget!)})`,
            );
          }
        }
      } else if (inst.kind === "branch" && inst.condition !== 1 && inst.condition !== 0) {
        const target = resolveFunction(inst.target);
        if (target && target.entryAddress !== fn.entryAddress) {
          addAnnotation(inst.address, "branch", `branch to ${displayNames.get(target.entryAddress)?.name} (${hexAddress6(inst.target)})`);
        }
      } else if (inst.kind === "branch" && inst.condition === 0) {
        const target = resolveFunction(inst.target);
        if (target && target.entryAddress !== fn.entryAddress) {
          addAnnotation(inst.address, "branch", `jumps to ${displayNames.get(target.entryAddress)?.name} (${hexAddress6(inst.target)})`);
        }
      }
    }

    // Подсистемные оценки.
    const scores = new Map<LiftedSubsystemId, number>();
    const evidence = new Map<LiftedSubsystemId, string[]>();
    const addScore = (subsystem: LiftedSubsystemId, score: number, note?: string): void => {
      scores.set(subsystem, (scores.get(subsystem) ?? 0) + score);
      if (note) {
        const list = evidence.get(subsystem) ?? [];
        if (!list.includes(note)) list.push(note);
        evidence.set(subsystem, list);
      }
    };
    const nameInfoForScore = displayNames.get(fn.entryAddress)!;
    const nameText = `${fn.name} ${nameInfoForScore.name} ${nameInfoForScore.description ?? ""}`;
    for (const match of subsystemScoresFromName(nameText)) {
      addScore(match.subsystem, match.score, match.evidence);
    }
    for (const mention of mentions) {
      if (mention.subsystem) {
        addScore(mention.subsystem, mention.strong ? 4 : 2, mention.evidence);
      }
    }
    for (const event of inputs.events) {
      const matchesId = event.targetId === id;
      const matchesAddress = event.address !== undefined && event.address === fn.entryAddress;
      if (!matchesId && !matchesAddress) continue;
      if (event.kind === "input") addScore("input", 3, `event ${event.id} (input)`);
      else if (event.kind === "audio") addScore("audio", 3, `event ${event.id} (audio)`);
      else if (event.kind === "entity") addScore("combat", 2, `event ${event.id} (entity)`);
      else if (event.kind === "phase" || event.kind === "frame" || event.kind === "interrupt") {
        addScore("system", 2, `event ${event.id} (${event.kind})`);
      }
    }

    preLifts.push({ linked: fn, id, name: nameInfoForScore.name, annotations, calls, mentions, scores, evidence });
  }

  // Распространение подсистем по графу вызовов (3 итерации, детерминированно).
  const preById = new Map(preLifts.map((pre) => [pre.id, pre]));
  for (let iteration = 0; iteration < 3; iteration++) {
    for (const pre of preLifts) {
      for (const call of pre.calls) {
        if (!call.targetId) continue;
        const targetPre = preById.get(call.targetId);
        if (!targetPre) continue;
        let bestSubsystem: LiftedSubsystemId | null = null;
        let bestScore = 0;
        for (const subsystem of LIFTED_SUBSYSTEMS) {
          const score = targetPre.scores.get(subsystem) ?? 0;
          if (score > bestScore) {
            bestScore = score;
            bestSubsystem = subsystem;
          }
        }
        if (bestSubsystem && bestScore >= 2) {
          const boosted = Math.max(1, Math.floor(bestScore / 3));
          pre.scores.set(bestSubsystem, (pre.scores.get(bestSubsystem) ?? 0) + boosted);
          const list = pre.evidence.get(bestSubsystem) ?? [];
          const note = `calls ${targetPre.name} (${bestSubsystem})`;
          if (!list.includes(note)) list.push(note);
          pre.evidence.set(bestSubsystem, list);
        }
      }
    }
  }

  // Фиксация подсистем и генерация TS.
  const liftedFunctions: Array<{
    pre: PreLift;
    subsystem: LiftedSubsystemId;
    confidence: LiftedConfidence;
    subEvidence: string[];
  }> = [];
  for (const pre of preLifts) {
    let best: LiftedSubsystemId | null = null;
    let bestScore = 0;
    for (const subsystem of LIFTED_SUBSYSTEMS) {
      if (subsystem === "other") continue;
      const score = pre.scores.get(subsystem) ?? 0;
      if (score > bestScore) {
        bestScore = score;
        best = subsystem;
      }
    }
    const subsystem: LiftedSubsystemId = best ?? "other";
    let confidence: LiftedConfidence = "low";
    if (best !== null) {
      if (bestScore >= 4) confidence = "high";
      else if (bestScore >= 2) confidence = "medium";
    }
    const subEvidence =
      best === null
        ? [`no subsystem evidence; default 'other'`]
        : [...(pre.evidence.get(subsystem) ?? [])];
    if (subEvidence.length === 0) subEvidence.push(`subsystem score ${bestScore}`);
    // Детерминированно ограничиваем количество evidence.
    const boundedEvidence = subEvidence.slice(0, 16);
    const entryAnnotation: LiftedAnnotation = {
      address: pre.linked.entryAddress,
      hexAddress: hexAddress6(pre.linked.entryAddress),
      kind: "subsystem",
      text: `subsystem ${subsystem} (${confidence})`,
      evidence: boundedEvidence,
    };
    pre.annotations.unshift(entryAnnotation);
    liftedFunctions.push({ pre, subsystem, confidence, subEvidence: boundedEvidence });
  }

  const descriptor: LiftTsFunctionInput[] = liftedFunctions.map(({ pre, subsystem, confidence, subEvidence }) => {
    const nameInfo = displayNames.get(pre.linked.entryAddress)!;
    const description =
      nameInfo.description ??
      `Lifted from linked M68k IR; subsystem ${subsystem} (${confidence}).`;
    return {
      id: pre.id,
      name: pre.name,
      entryAddress: pre.linked.entryAddress,
      endAddress: pre.linked.endAddress,
      subsystem,
      instructions: pre.linked.instructions,
      annotations: pre.annotations,
      description,
      subsystemEvidence: subEvidence,
      subsystemConfidence: confidence,
    };
  });

  const nonEmptySubsystems = LIFTED_SUBSYSTEMS.filter((subsystem) =>
    liftedFunctions.some((item) => item.subsystem === subsystem),
  );
  const tsResult = buildLiftedTypeScriptFiles({
    functions: descriptor,
    subsystemOrder: nonEmptySubsystems,
  });
  warnings.push(...tsResult.warnings);

  const functions: LiftedFunction[] = liftedFunctions.map(({ pre, subsystem, confidence, subEvidence }) => {
    const source = tsResult.functionSources.get(pre.id);
    if (!source) throw new Error(`Missing lifted source for ${pre.id}`);
    const nameInfo = displayNames.get(pre.linked.entryAddress)!;
    return {
      id: pre.id,
      key: pre.linked.id,
      name: pre.name,
      originalName: nameInfo.originalName,
      entryAddress: pre.linked.entryAddress,
      endAddress: pre.linked.endAddress,
      hexAddress: hexAddress6(pre.linked.entryAddress),
      hexEndAddress: hexAddress6(pre.linked.endAddress),
      region: pre.linked.region,
      instructionCount: pre.linked.instructionCount,
      subsystem,
      subsystemConfidence: confidence,
      subsystemEvidence: subEvidence,
      signature: `${pre.name}(memory: M68kCoreMemory, state: M68kCoreState): void`,
      ...(nameInfo.description !== undefined ? { description: nameInfo.description } : {}),
      annotations: pre.annotations,
      calls: pre.calls,
      source,
      sourceSha256: sha256Hex(source),
      lineCount: source.split("\n").length,
      warnings: tsResult.functionWarnings.get(pre.id) ?? [],
    };
  });

  const subsystems = nonEmptySubsystems.map((subsystem) => {
    const members = liftedFunctions.filter((item) => item.subsystem === subsystem);
    const subsystemEvidence: string[] = [];
    for (const item of members) {
      for (const note of item.subEvidence) {
        const text = `${item.pre.name}: ${note}`;
        if (!subsystemEvidence.includes(text)) subsystemEvidence.push(text);
        if (subsystemEvidence.length >= 128) break;
      }
      if (subsystemEvidence.length >= 128) break;
    }
    return {
      id: subsystem,
      title: LIFTED_SUBSYSTEM_TITLES[subsystem],
      file: subsystemFileName(subsystem),
      functionIds: members.map((item) => item.pre.id),
      evidence: subsystemEvidence,
    };
  });

  const annotationsCount = functions.reduce((sum, fn) => sum + fn.annotations.length, 0);
  const annotatedFunctions = functions.filter((fn) => fn.annotations.length > 0).length;
  const unresolvedCalls = functions.reduce(
    (sum, fn) => sum + fn.calls.filter((call) => call.targetId === null).length,
    0,
  );
  const totalInstructions = functions.reduce((sum, fn) => sum + fn.instructionCount, 0);
  const liftedLines = functions.reduce((sum, fn) => sum + fn.lineCount, 0);
  const draft: Omit<LiftedProgram, "contentHash"> = {
    schemaVersion: LIFTED_PROGRAM_SCHEMA_VERSION,
    format: LIFTED_PROGRAM_FORMAT,
    generator: LIFTED_PROGRAM_GENERATOR,
    generatorVersion: LIFTED_PROGRAM_GENERATOR_VERSION,
    ...(options.game !== undefined ? { game: options.game } : {}),
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    source: {
      linkedHash: linked.contentHash,
      entryAddress: linked.entryAddress,
      functionCount: functions.length,
      instructionCount: totalInstructions,
      dataSegments: linked.dataSegments.length,
    },
    sources: {
      codeMap: inputs.hasCodeMap,
      markup: inputs.hasMarkup,
      config: inputs.hasConfig,
      gameplay: inputs.hasGameplay,
    },
    subsystems,
    functions,
    files: tsResult.files,
    summary: {
      functions: functions.length,
      subsystems: subsystems.length,
      annotatedFunctions,
      annotations: annotationsCount,
      instructions: totalInstructions,
      liftedLines,
      unresolvedCalls,
      warnings: warnings.length,
    },
    warnings,
  };
  const report: LiftedProgram = {
    ...draft,
    contentHash: computeLiftedProgramHash(draft),
  };
  return parseLiftedProgram(report);
}

export function stringifyLiftedProgram(program: LiftedProgram): string {
  return `${JSON.stringify(program, null, 2)}\n`;
}
