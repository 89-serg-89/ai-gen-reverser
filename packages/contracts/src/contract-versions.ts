// Этап 15.3: единый реестр версий контрактов (артефактов/конфигов/отчётов).
// Браузерно-безопасный модуль: только метаданные и чистая детекция документа,
// без Node-builtins (импортируются только константы контрактов, не схемы).

import { BASE_PACK_SCHEMA_VERSION } from "./base-pack.js";
import { EXACT_CORE_FORMAT, EXACT_CORE_SCHEMA_VERSION } from "./exact-core.js";
import { FULL_REVERSE_MANIFEST_SCHEMA_VERSION } from "./full-report.js";
import {
  GAME_BUDGETS_CONFIG_FORMAT,
  GAME_BUDGETS_FORMAT,
  GAME_BUDGETS_SCHEMA_VERSION,
  GAME_USAGE_FORMAT,
} from "./game-budgets.js";
import { GENERATED_RULES_FORMAT, GENERATED_RULES_SCHEMA_VERSION } from "./generated-rules.js";
import {
  LEGAL_CONTOUR_FORMAT,
  LEGAL_CONTOUR_SCHEMA_VERSION,
} from "./legal-contour.js";
import { LIFTED_PROGRAM_FORMAT, LIFTED_PROGRAM_SCHEMA_VERSION } from "./lifted-program.js";
import { MUTABILITY_MARKUP_FORMAT, MUTABILITY_MARKUP_SCHEMA_VERSION } from "./mutability-markup.js";
import { PROJECT_EXPORT_FORMAT, PROJECT_EXPORT_SCHEMA_VERSION } from "./project-export.js";
import { PROJECT_SCHEMA_VERSION } from "./project.js";
import {
  PROCESS_QUEUE_CACHE_FORMAT,
  PROCESS_QUEUE_FORMAT,
  PROCESS_QUEUE_SCHEMA_VERSION,
} from "./process-queue.js";
import { QUALITY_PASSPORT_FORMAT, QUALITY_PASSPORT_SCHEMA_VERSION } from "./quality-passport.js";
import { REMAKE_PACK_SCHEMA_VERSION } from "./remake-pack.js";
import { REMAKE_SAVE_STATE_FORMAT, REMAKE_SAVE_STATE_SCHEMA_VERSION } from "./remake-save-state.js";
import { GAME_MODEL_FORMAT, GAME_MODEL_SCHEMA_VERSION } from "./game-model.js";
import {
  GAME_MODEL_EXTRACTION_FORMAT,
  GAME_MODEL_EXTRACTION_SCHEMA_VERSION,
} from "./game-model-extraction.js";
import { OPEN_LOGIC_FORMAT, OPEN_LOGIC_SCHEMA_VERSION } from "./open-logic.js";
import { FUNCTION_DISPATCH_FORMAT, FUNCTION_DISPATCH_SCHEMA_VERSION } from "./function-dispatch.js";
import {
  SEMANTIC_COVERAGE_FORMAT,
  SEMANTIC_COVERAGE_SCHEMA_VERSION,
  SEMANTIC_RETELLING_FORMAT,
  SEMANTIC_RETELLING_SCHEMA_VERSION,
} from "./semantic-coverage.js";
import { SOUND_BANK_SCHEMA_VERSION } from "./sound-bank.js";
import { SUBSYSTEM_MIGRATION_FORMAT, SUBSYSTEM_MIGRATION_SCHEMA_VERSION } from "./subsystem-migration.js";
import { VDP_STATE_FORMAT, VDP_STATE_SCHEMA_VERSION } from "./vdp-state.js";
import { canonicalJson, sha256Hex } from "./content-hash.js";

export const CONTRACT_REGISTRY_VERSION = 1 as const;

/** Политика совместимости: миграции только вперёд и непрерывной цепочкой; будущие версии не читаются молча. */
export const CONTRACT_VERSION_POLICY = {
  forwardOnly: true,
  requireContinuousChain: true,
  allowFutureVersions: false,
  missingMigration: "unsupported-old",
} as const;

export const CONTRACT_KINDS = ["artifact", "config", "report", "state"] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];

export const CONTRACT_VERSION_STATUSES = [
  "current",
  "outdated",
  "unsupported-old",
  "unsupported-future",
  "unversioned",
  "unknown-format",
] as const;
export type ContractVersionStatus = (typeof CONTRACT_VERSION_STATUSES)[number];

export interface ContractDescriptor {
  /** Стабильный ID контракта (не зависит от литерала `format`). */
  id: string;
  kind: ContractKind;
  /** Литерал поля `format`, если документ его содержит; `null` — формат определяется по пути/имени. */
  format: string | null;
  currentVersion: number;
  /** Версии, которые читатель умеет поднять до текущей (цепочкой миграций). */
  supportedVersions: readonly number[];
  /** Подсказки по имени/суффиксу пути для документов без поля `format`. */
  pathHints: readonly string[];
  /** Дополнительные подстроки POSIX-пути (например, `/levels/`). */
  pathContains?: readonly string[];
  description: string;
}

/**
 * Единственный источник истины по версиям контрактов для миграций/совместимости.
 * `format`-литералы и версии импортируются из самих контрактов; для форматов,
 * объявленных в Extractor (diagnostics), значения синхронизированы с их константами.
 */
export const CONTRACT_DESCRIPTORS: readonly ContractDescriptor[] = [
  {
    id: "remake-pack",
    kind: "artifact",
    format: null,
    currentVersion: REMAKE_PACK_SCHEMA_VERSION,
    supportedVersions: [REMAKE_PACK_SCHEMA_VERSION],
    pathHints: ["pack.json"],
    description: "Remake Pack v1 (игровые данные/сцены/ассеты/логика)",
  },
  {
    id: "sound-bank",
    kind: "artifact",
    format: null,
    currentVersion: SOUND_BANK_SCHEMA_VERSION,
    supportedVersions: [SOUND_BANK_SCHEMA_VERSION],
    pathHints: ["sound-bank.json", "soundbank.json"],
    description: "SoundBank v2 (патчи/треки/сэмплы/события)",
  },
  {
    id: "full-report",
    kind: "report",
    format: null,
    currentVersion: FULL_REVERSE_MANIFEST_SCHEMA_VERSION,
    supportedVersions: [FULL_REVERSE_MANIFEST_SCHEMA_VERSION],
    pathHints: ["manifest.json"],
    description: "FullReverseManifest (`full-reverse`: манифест извлечения)",
  },
  {
    id: "base-pack",
    kind: "artifact",
    format: null,
    currentVersion: BASE_PACK_SCHEMA_VERSION,
    supportedVersions: [BASE_PACK_SCHEMA_VERSION],
    pathHints: ["base.json", "base-pack.json"],
    description: "Base Pack v2 (неизменяемая база)",
  },
  {
    id: "project",
    kind: "artifact",
    format: null,
    currentVersion: PROJECT_SCHEMA_VERSION,
    supportedVersions: [PROJECT_SCHEMA_VERSION],
    pathHints: ["project.json"],
    description: "Project v1 (слои правок поверх Base Pack)",
  },
  {
    id: "project-export",
    kind: "artifact",
    format: PROJECT_EXPORT_FORMAT,
    currentVersion: PROJECT_EXPORT_SCHEMA_VERSION,
    supportedVersions: [PROJECT_EXPORT_SCHEMA_VERSION],
    pathHints: ["project-export.json"],
    description: "Экспорт слоёв Project отдельно от базы (`project-export` v1)",
  },
  {
    id: "exact-core",
    kind: "artifact",
    format: EXACT_CORE_FORMAT,
    currentVersion: EXACT_CORE_SCHEMA_VERSION,
    supportedVersions: [EXACT_CORE_SCHEMA_VERSION],
    pathHints: ["exact-core.json"],
    description: "Манифест точного ядра (`exact-core` v1)",
  },
  {
    id: "lifted-program",
    kind: "artifact",
    format: LIFTED_PROGRAM_FORMAT,
    currentVersion: LIFTED_PROGRAM_SCHEMA_VERSION,
    supportedVersions: [LIFTED_PROGRAM_SCHEMA_VERSION],
    pathHints: ["lifted-program.json"],
    description: "Автоаннотация/подъём IR (`lifted-program` v1)",
  },
  {
    id: "subsystem-migration",
    kind: "report",
    format: SUBSYSTEM_MIGRATION_FORMAT,
    currentVersion: SUBSYSTEM_MIGRATION_SCHEMA_VERSION,
    supportedVersions: [SUBSYSTEM_MIGRATION_SCHEMA_VERSION],
    pathHints: ["subsystem-migration.json"],
    description: "Отчёт миграции подсистем (`subsystem-migration` v1)",
  },
  {
    id: "generated-rules",
    kind: "artifact",
    format: GENERATED_RULES_FORMAT,
    currentVersion: GENERATED_RULES_SCHEMA_VERSION,
    supportedVersions: [GENERATED_RULES_SCHEMA_VERSION],
    pathHints: ["generated-rules.json"],
    description: "Сгенерированные правила/данные (`generated-rules` v1)",
  },
  {
    id: "gameplay",
    kind: "artifact",
    format: null,
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["gameplay.json"],
    description: "GameplayAsset (`gameplay/gameplay.json` v1)",
  },
  {
    id: "level",
    kind: "artifact",
    format: null,
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["level.json"],
    pathContains: ["/levels/"],
    description: "LevelAsset (`levels/<name>.json` v1)",
  },
  {
    id: "mutability-markup",
    kind: "report",
    format: MUTABILITY_MARKUP_FORMAT,
    currentVersion: MUTABILITY_MARKUP_SCHEMA_VERSION,
    supportedVersions: [MUTABILITY_MARKUP_SCHEMA_VERSION],
    pathHints: ["mutability_markup.json", "mutability-markup.json"],
    description: "Разметка изменяемости (`mutability-markup` v1)",
  },
  {
    id: "semantic-coverage",
    kind: "report",
    format: SEMANTIC_COVERAGE_FORMAT,
    currentVersion: SEMANTIC_COVERAGE_SCHEMA_VERSION,
    supportedVersions: [SEMANTIC_COVERAGE_SCHEMA_VERSION],
    pathHints: ["semantic-coverage.json"],
    description: "Метрика доли пересказанного кода (`semantic-coverage` v1)",
  },
  {
    id: "semantic-retelling",
    kind: "artifact",
    format: SEMANTIC_RETELLING_FORMAT,
    currentVersion: SEMANTIC_RETELLING_SCHEMA_VERSION,
    supportedVersions: [SEMANTIC_RETELLING_SCHEMA_VERSION],
    pathHints: ["retellings.json"],
    description: "Манифест пересказа функций (`semantic-retelling` v1)",
  },
  {
    id: "quality-passport",
    kind: "report",
    format: QUALITY_PASSPORT_FORMAT,
    currentVersion: QUALITY_PASSPORT_SCHEMA_VERSION,
    supportedVersions: [QUALITY_PASSPORT_SCHEMA_VERSION],
    pathHints: ["passport.json"],
    description: "Паспорт качества корпуса (`quality-passport` v1)",
  },
  {
    id: "process-queue",
    kind: "report",
    format: PROCESS_QUEUE_FORMAT,
    currentVersion: PROCESS_QUEUE_SCHEMA_VERSION,
    supportedVersions: [PROCESS_QUEUE_SCHEMA_VERSION],
    pathHints: ["report.json"],
    description: "Отчёт очереди «обработать всё» (`process-queue` v1)",
  },
  {
    id: "process-queue-cache",
    kind: "state",
    format: PROCESS_QUEUE_CACHE_FORMAT,
    currentVersion: PROCESS_QUEUE_SCHEMA_VERSION,
    supportedVersions: [PROCESS_QUEUE_SCHEMA_VERSION],
    pathHints: ["cache.json"],
    description: "Кэш очереди по хэшу ROM (`process-queue-cache` v1)",
  },
  {
    id: "game-budgets-config",
    kind: "config",
    format: GAME_BUDGETS_CONFIG_FORMAT,
    currentVersion: GAME_BUDGETS_SCHEMA_VERSION,
    supportedVersions: [GAME_BUDGETS_SCHEMA_VERSION],
    pathHints: ["budgets.json"],
    description: "Конфиг бюджетов на игру (`game-budgets-config` v1)",
  },
  {
    id: "game-usage",
    kind: "state",
    format: GAME_USAGE_FORMAT,
    currentVersion: GAME_BUDGETS_SCHEMA_VERSION,
    supportedVersions: [GAME_BUDGETS_SCHEMA_VERSION],
    pathHints: ["usage.json"],
    description: "Журнал использования ресурсов/ИИ по играм (`game-usage` v1)",
  },
  {
    id: "game-budgets",
    kind: "report",
    format: GAME_BUDGETS_FORMAT,
    currentVersion: GAME_BUDGETS_SCHEMA_VERSION,
    supportedVersions: [GAME_BUDGETS_SCHEMA_VERSION],
    pathHints: ["game-budgets.json"],
    description: "Отчёт бюджетов на игру (`game-budgets` v1)",
  },
  {
    id: "contract-migrations",
    kind: "report",
    format: "contract-migrations",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["migrations.json", "contract-migrations.json"],
    description: "Отчёт о проверке/миграции версий контрактов (`contract-migrations` v1)",
  },
  {
    id: "legal-contour",
    kind: "report",
    format: LEGAL_CONTOUR_FORMAT,
    currentVersion: LEGAL_CONTOUR_SCHEMA_VERSION,
    supportedVersions: [LEGAL_CONTOUR_SCHEMA_VERSION],
    pathHints: ["legal-contour.json"],
    pathContains: ["/legal/"],
    description: "Отчёт правового контура (`legal-contour` v1)",
  },
  {
    id: "vdp-state",
    kind: "state",
    format: VDP_STATE_FORMAT,
    currentVersion: VDP_STATE_SCHEMA_VERSION,
    supportedVersions: [VDP_STATE_SCHEMA_VERSION],
    pathHints: [],
    description: "Снимок VDP (`vdp-state` v1)",
  },
  {
    id: "remake-save-state",
    kind: "state",
    format: REMAKE_SAVE_STATE_FORMAT,
    currentVersion: REMAKE_SAVE_STATE_SCHEMA_VERSION,
    supportedVersions: [REMAKE_SAVE_STATE_SCHEMA_VERSION],
    pathHints: [],
    description: "Save state браузерного ремейка (`remake-save-state` v1: GameRuntime и кампания open-logic)",
  },
  {
    id: "game-model",
    kind: "artifact",
    format: GAME_MODEL_FORMAT,
    currentVersion: GAME_MODEL_SCHEMA_VERSION,
    supportedVersions: [GAME_MODEL_SCHEMA_VERSION],
    pathHints: ["game_model.json"],
    description: "Data-driven игровая модель ремейка (`game-model` v1)",
  },
  {
    id: "game-model-extraction",
    kind: "report",
    format: GAME_MODEL_EXTRACTION_FORMAT,
    currentVersion: GAME_MODEL_EXTRACTION_SCHEMA_VERSION,
    supportedVersions: [GAME_MODEL_EXTRACTION_SCHEMA_VERSION],
    pathHints: ["game-model/extraction.json"],
    description: "Отчёт извлечения игровой модели с evidence/confidence (`game-model-extraction` v1)",
  },
  {
    id: "open-logic",
    kind: "report",
    format: OPEN_LOGIC_FORMAT,
    currentVersion: OPEN_LOGIC_SCHEMA_VERSION,
    supportedVersions: [OPEN_LOGIC_SCHEMA_VERSION],
    pathHints: ["open_logic.json", "open-logic.json"],
    description:
      "Отчёт скриптовой сверки открытых функций 17.3–17.5 (поток/ввод/камера/HUD, движение/бой/экономика/ИИ, скрипты миссий и правила победы/поражения; состояние/кадры, `open-logic` v1)",
  },
  {
    id: "function-dispatch",
    kind: "report",
    format: FUNCTION_DISPATCH_FORMAT,
    currentVersion: FUNCTION_DISPATCH_SCHEMA_VERSION,
    supportedVersions: [FUNCTION_DISPATCH_SCHEMA_VERSION],
    pathHints: ["function-dispatch.json"],
    description:
      "Карта диспетчера функций native/open/override и политика публикуемой remake-сборки (`function-dispatch` v1)",
  },
  // Документы, объявленные в Extractor (диагностические/трассовые форматы).
  {
    id: "hardware-trace",
    kind: "state",
    format: "hardware-trace",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "HardwareTrace v1 (дельты VDP/звука/ввода/RAM)",
  },
  {
    id: "browser-corpus",
    kind: "report",
    format: "browser-corpus",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Отчёт браузерного корпуса (`browser-corpus` v1)",
  },
  {
    id: "rom-corpus",
    kind: "report",
    format: "rom-corpus",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Отчёт корпуса ROM (`rom-corpus` v1)",
  },
  {
    id: "differential-bench",
    kind: "report",
    format: "differential-bench",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Отчёт дифференциального стенда (`differential-bench` v1)",
  },
  {
    id: "oracle-trace-cache",
    kind: "state",
    format: "oracle-trace-cache",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Кэш эталонных трасс оракула (`oracle-trace-cache` v1)",
  },
  {
    id: "m68k-equivalence",
    kind: "report",
    format: "m68k-equivalence",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["equivalence.json"],
    description: "Отчёт эквивалентности HLE-ядра (`m68k-equivalence` v1)",
  },
  {
    id: "vdp-golden",
    kind: "report",
    format: "vdp-golden",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Отчёт golden-сверки VDP (`vdp-golden` v1)",
  },
  {
    id: "code-map",
    kind: "report",
    format: "code-map",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["code-map.json"],
    description: "Карта кода (`code-map` v1)",
  },
  {
    id: "data-map",
    kind: "report",
    format: "data-map",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["data-map.json"],
    description: "Карта данных (`data-map` v1)",
  },
  {
    id: "sound-map",
    kind: "report",
    format: "sound-map",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["sound-map.json"],
    description: "Карта звука (`sound-map` v1)",
  },
  {
    id: "autoconfig",
    kind: "report",
    format: "autoconfig",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["autoconfig.json"],
    description: "Черновик конфига (`autoconfig` v1)",
  },
  {
    id: "corpus-metrics",
    kind: "report",
    format: "corpus-metrics",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["corpus-metrics.json"],
    description: "Метрики корпуса (`corpus-metrics` v1)",
  },
  {
    id: "m68k-ir",
    kind: "artifact",
    format: "m68k-ir",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "M68k IR (`m68k-ir` v1)",
  },
  {
    id: "m68k-linked-program",
    kind: "artifact",
    format: "m68k-linked-program",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: [],
    description: "Связанная M68k-программа (`m68k-linked-program` v1)",
  },
  {
    id: "linked-core",
    kind: "artifact",
    format: "linked-core",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["linked-core.json"],
    description: "Манифест связанного ядра (`linked-core` v1)",
  },
  {
    id: "native-core",
    kind: "artifact",
    format: "native-core",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["native-core.json"],
    description: "Манифест AOT-ядра (`native-core` v1)",
  },
  {
    id: "vdp-assets",
    kind: "report",
    format: "vdp-assets",
    currentVersion: 1,
    supportedVersions: [1],
    pathHints: ["vdp-assets.json"],
    description: "Ассеты из состояния VDP (`vdp-assets` v1)",
  },
];

export function getContractDescriptor(id: string): ContractDescriptor | undefined {
  return CONTRACT_DESCRIPTORS.find((descriptor) => descriptor.id === id);
}

export function getContractDescriptorByFormat(format: string): ContractDescriptor | undefined {
  return CONTRACT_DESCRIPTORS.find((descriptor) => descriptor.format === format);
}

/** Детерминированный порядок реестра и SHA-256 для отчётов/проверок дрейфа. */
export function contractRegistryFingerprint(): string {
  return sha256Hex(
    canonicalJson({
      registryVersion: CONTRACT_REGISTRY_VERSION,
      contracts: CONTRACT_DESCRIPTORS.map((descriptor) => ({
        id: descriptor.id,
        kind: descriptor.kind,
        format: descriptor.format,
        currentVersion: descriptor.currentVersion,
        supportedVersions: [...descriptor.supportedVersions].sort((a, b) => a - b),
      })),
    }),
  );
}

function normalizePathHint(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Находит контракт по имени файла/суффиксу пути (для документов без `format`). */
export function findContractDescriptorByPathHint(
  relativePath: string,
): { descriptor: ContractDescriptor; hint: string } | undefined {
  const normalized = normalizePathHint(relativePath).toLowerCase();
  const baseName = normalized.split("/").pop() ?? normalized;
  // Сначала более длинные/специфичные суффиксы (project-export.json важнее project.json).
  const candidates: Array<{ descriptor: ContractDescriptor; hint: string; score: number }> = [];
  for (const descriptor of CONTRACT_DESCRIPTORS) {
    for (const hint of descriptor.pathHints) {
      const lower = hint.toLowerCase();
      if (normalized === lower || normalized.endsWith(`/${lower}`)) {
        candidates.push({ descriptor, hint, score: lower.length + 100 });
      } else if (baseName === lower) {
        candidates.push({ descriptor, hint, score: lower.length });
      }
    }
    for (const fragment of descriptor.pathContains ?? []) {
      const lower = fragment.toLowerCase();
      if (normalized.includes(lower)) {
        candidates.push({ descriptor, hint: fragment, score: lower.length });
      }
    }
  }
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.descriptor.id < b.descriptor.id ? -1 : a.descriptor.id > b.descriptor.id ? 1 : 0;
  });
  const best = candidates[0];
  return best ? { descriptor: best.descriptor, hint: best.hint } : undefined;
}

export interface ContractDetection {
  descriptor: ContractDescriptor | null;
  /** Фактический `format` из документа (если есть строка). */
  format: string | null;
  /** Фактическая `schemaVersion` из документа (если целое неотрицательное число). */
  schemaVersion: number | null;
  status: ContractVersionStatus;
  /** Как контракт был опознан. */
  detectedBy: "format" | "path-hint" | "explicit" | "none";
}

function classifyVersion(descriptor: ContractDescriptor, schemaVersion: number | null): ContractVersionStatus {
  if (schemaVersion === null) return "unversioned";
  if (schemaVersion === descriptor.currentVersion) return "current";
  if (descriptor.supportedVersions.includes(schemaVersion)) return "outdated";
  if (schemaVersion > descriptor.currentVersion) return "unsupported-future";
  return "unsupported-old";
}

/** Детектирует контракт/версию JSON-значения без его полной валидации. */
export function detectContractDocument(
  value: unknown,
  options: { relativePath?: string; contractId?: string } = {},
): ContractDetection {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { descriptor: null, format: null, schemaVersion: null, status: "unknown-format", detectedBy: "none" };
  }
  const record = value as Record<string, unknown>;
  const format = typeof record.format === "string" ? record.format : null;
  const versionValue = record.schemaVersion;
  const schemaVersion =
    typeof versionValue === "number" && Number.isInteger(versionValue) && versionValue >= 0 ? versionValue : null;

  let descriptor: ContractDescriptor | undefined;
  let detectedBy: ContractDetection["detectedBy"] = "none";
  if (options.contractId !== undefined) {
    descriptor = getContractDescriptor(options.contractId);
    if (descriptor !== undefined && (descriptor.format !== null || format !== null) && descriptor.format !== format) {
      return { descriptor: null, format, schemaVersion, status: "unknown-format", detectedBy: "none" };
    }
    if (descriptor !== undefined) detectedBy = "explicit";
    else {
      return { descriptor: null, format, schemaVersion, status: "unknown-format", detectedBy: "none" };
    }
  } else if (format !== null) {
    descriptor = getContractDescriptorByFormat(format);
    if (descriptor !== undefined) detectedBy = "format";
  }
  if (descriptor === undefined && format === null && options.relativePath !== undefined) {
    const hinted = findContractDescriptorByPathHint(options.relativePath);
    if (hinted !== undefined) {
      descriptor = hinted.descriptor;
      detectedBy = "path-hint";
    }
  }
  if (descriptor === undefined) {
    return { descriptor: null, format, schemaVersion, status: "unknown-format", detectedBy };
  }
  return {
    descriptor,
    format,
    schemaVersion,
    status: classifyVersion(descriptor, schemaVersion),
    detectedBy,
  };
}

/** Однострочное описание версии для консольного вывода/отчётов. */
export function formatContractVersion(descriptor: ContractDescriptor): string {
  return `${descriptor.id} v${descriptor.currentVersion} (${descriptor.kind}${
    descriptor.format !== null ? `, format=${descriptor.format}` : ""
  })`;
}
