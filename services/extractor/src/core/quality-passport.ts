// Этап 15.2: паспорт качества A/B/C/D, кластеризация ошибок («одна причина — много игр»),
// автоочередь доработок и перепрогон корпуса после улучшения (fingerprint/improvement).

import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  QUALITY_PASSPORT_CAUSE_CATEGORIES,
  QUALITY_PASSPORT_GRADES,
  QUALITY_PASSPORT_MAX_CAUSES_PER_ENTRY,
  QUALITY_PASSPORT_MAX_FRAMES,
  QUALITY_PASSPORT_MAX_HISTORY,
  QUALITY_PASSPORT_RERUN_REASONS,
  QUALITY_PASSPORT_RULES_VERSION,
  QUALITY_PASSPORT_SCHEMA_VERSION,
  QUALITY_PASSPORT_SCORE_BY_GRADE,
  QUALITY_PASSPORT_SOURCE_ENGINE,
  QUALITY_PASSPORT_SOURCE_VERSION,
  computeQualityPassportEntryHash,
  createEmptyQualityPassportArtifacts,
  validateQualityPassportReport,
  type QualityCauseCategory,
  type QualityGrade,
  type QualityGradeCounts,
  type QualityPassportArtifacts,
  type QualityPassportChanges,
  type QualityPassportCheck,
  type QualityPassportCluster,
  type QualityPassportCorpusEvidence,
  type QualityPassportEntry,
  type QualityPassportHistoryEntry,
  type QualityPassportKind,
  type QualityPassportQueueItem,
  type QualityPassportReport,
  type QualityPassportRerunReason,
  type QualityPassportSummary,
} from "@ai-gen-reverser/contracts/quality-passport.js";
import {
  MAX_CORPUS_FRAMES,
  runCorpus,
  type CorpusEntry,
  type CorpusEntryReport,
  type CorpusKind,
} from "../oracle/corpus.js";
import { compareNames } from "./game-identity.js";
import { parseOracleInputScript } from "../oracle/oracle-input.js";
import { collectQualityPassportArtifacts } from "./quality-passport-artifacts.js";
import { redactQualityPaths } from "./quality-passport-sanitize.js";

export type QualityPassportEvidence = {
  corpus: QualityPassportCorpusEvidence;
  artifacts: QualityPassportArtifacts;
};

export class QualityPassportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QualityPassportError";
  }
}

export { QUALITY_PASSPORT_SCORE_BY_GRADE };

// Реальные игры показывают первый видимый экран (меню/титул) после ~100–140 кадров;
// 30 кадров из corpus по умолчанию дают им corpus.no-display → D. Для паспорта по
// умолчанию берём 240 кадров, сохраняя возможность переопределить `--frames`.
export const DEFAULT_QUALITY_PASSPORT_FRAMES = 240;

interface FixedCauseDefinition {
  category: QualityCauseCategory;
  title: string;
  action: string;
}

const FIXED_CAUSES: Record<string, FixedCauseDefinition> = {
  "core.missing": {
    category: "core",
    title: "Exact core artifact is missing",
    action: "Run `recompile --link` (or `process-all --mode exact`) for affected ROMs and rerun the passport.",
  },
  "core.exact-core-missing": {
    category: "core",
    title: "exact-core.json is missing or invalid",
    action: "Rebuild the exact core manifest (`recompile --link`) for affected ROMs.",
  },
  "core.linked-core-missing": {
    category: "core",
    title: "linked-core.json is missing or invalid",
    action: "Rebuild the linked core (`recompile --link`) for affected ROMs.",
  },
  "core.incoherent": {
    category: "core",
    title: "exact-core and linked-core manifests disagree",
    action: "Rebuild both core manifests from the same linked core and rerun the passport.",
  },
  "core.wasm-missing": {
    category: "core",
    title: "Compiled WASM core is missing",
    action: "Rebuild the linked core artifacts (`program.linked.wasm`) for affected ROMs.",
  },
  "core.rom-image-missing": {
    category: "core",
    title: "ROM image for browser fidelity mode is missing",
    action: "Rebuild exact-core with `files.romImage` (`program.linked.rom`) for affected ROMs.",
  },
  "core.invalid": {
    category: "core",
    title: "Exact core artifacts are invalid",
    action: "Inspect the exact-core/linked-core validation error and rebuild the core for affected ROMs.",
  },
  "remake.missing": {
    category: "remake",
    title: "Remake Pack is missing",
    action: "Run `extract-all` / `process-all --mode remake` for affected ROMs.",
  },
  "remake.invalid": {
    category: "remake",
    title: "Remake Pack is invalid",
    action: "Fix Remake Pack export/validation errors and rerun extraction for affected ROMs.",
  },
  "remake.incomplete": {
    category: "remake",
    title: "Remake Pack has no scenes or assets",
    action: "Fix scene/asset extraction or generated rules so the Remake Pack becomes playable.",
  },
  "semantic.lifted-missing": {
    category: "semantic",
    title: "Lifted program is missing",
    action: "Run `lift-ir` / `extract-all` to produce `lifted/lifted-program.json`.",
  },
  "semantic.lifted-invalid": {
    category: "semantic",
    title: "Lifted program is invalid",
    action: "Fix lifted-program generation/validation and rerun `lift-ir`.",
  },
  "semantic.rules-missing": {
    category: "semantic",
    title: "Generated rules are missing",
    action: "Run `generate-rules` / `extract-all` to produce `gameplay/generated-rules.json`.",
  },
  "semantic.rules-invalid": {
    category: "semantic",
    title: "Generated rules are invalid",
    action: "Fix generated-rules validation errors and rerun `generate-rules`.",
  },
  "semantic.markup-missing": {
    category: "semantic",
    title: "Mutability markup is missing",
    action: "Run `mutability-markup` / `extract-all` to produce `analysis/mutability_markup.json`.",
  },
  "semantic.markup-invalid": {
    category: "semantic",
    title: "Mutability markup is invalid",
    action: "Fix mutability-markup validation errors and rerun `mutability-markup`.",
  },
  "semantic.coverage-missing": {
    category: "semantic",
    title: "Semantic coverage report is missing",
    action: "Run `semantic-coverage` (migration/retellings) to measure retold code share.",
  },
  "semantic.coverage-invalid": {
    category: "semantic",
    title: "Semantic coverage report is invalid",
    action: "Fix semantic-coverage inputs/validation and regenerate the report.",
  },
  "semantic.coverage-incomplete": {
    category: "semantic",
    title: "Semantic retelling coverage is incomplete",
    action: "Migrate/retell the remaining functions (see `semantic-coverage` gaps) and rerun the passport.",
  },
  "oracle.unverified": {
    category: "oracle",
    title: "Exact-copy equivalence is not verified",
    action: "Run `equivalence`/`corpus --oracle` or add a valid equivalence report for affected ROMs.",
  },
  "oracle.frame-divergence": {
    category: "oracle",
    title: "VDP frames diverge from the oracle",
    action: "Fix exact-core/HLE timing or rendering divergence and rerun equivalence.",
  },
  "oracle.ram-divergence": {
    category: "oracle",
    title: "RAM snapshot diverges from the oracle",
    action: "Fix exact-core memory/state divergence and rerun equivalence.",
  },
  "oracle.audio-divergence": {
    category: "oracle",
    title: "Audio output diverges from the oracle",
    action: "Fix exact-core sound emulation divergence and rerun equivalence.",
  },
  "oracle.equivalence-invalid": {
    category: "oracle",
    title: "Equivalence report is invalid",
    action: "Regenerate `analysis/equivalence.json` with a valid `equivalence` run.",
  },
  "oracle.equivalence-incomplete": {
    category: "oracle",
    title: "Equivalence report is not fully equivalent",
    action: "Inspect the equivalence mismatches and fix the exact core.",
  },
  "corpus.step-limit": {
    category: "corpus",
    title: "Corpus run hit the step limit before the first frame",
    action: "Investigate startup loops/step budgets for affected ROMs and rerun the corpus.",
  },
  "corpus.no-display": {
    category: "corpus",
    title: "No visible VDP frame (display disabled)",
    action: "Investigate VDP initialisation in affected ROMs and extend corpus/emulator coverage.",
  },
  "corpus.no-menu": {
    category: "corpus",
    title: "No stable menu / input response detected",
    action: "Investigate input handling or menu detection thresholds for affected ROMs.",
  },
  "corpus.no-gameplay": {
    category: "corpus",
    title: "No gameplay dynamics after menu/input",
    action: "Investigate gameplay detection/input script coverage for affected ROMs.",
  },
  "corpus.failed": {
    category: "corpus",
    title: "Corpus run did not start",
    action: "Inspect emulator startup diagnostics for affected ROMs.",
  },
  "io.empty-rom": {
    category: "io",
    title: "ROM file is empty",
    action: "Provide a non-empty ROM file.",
  },
  "io.rom-too-large": {
    category: "io",
    title: "ROM file is too large",
    action: "Provide a supported ROM size (<= 32 MiB).",
  },
  "io.not-found": {
    category: "io",
    title: "Required input file was not found",
    action: "Restore the missing input file inside `workspace/` and rerun.",
  },
  "io.permission-denied": {
    category: "io",
    title: "File access was denied",
    action: "Fix file permissions inside `workspace/` and rerun.",
  },
  "io.invalid-json": {
    category: "io",
    title: "JSON input could not be parsed",
    action: "Fix or regenerate the corrupted JSON artifact and rerun.",
  },
  "tool.r2-missing": {
    category: "tool",
    title: "radare2 (r2) is not available",
    action: "Install radare2 (or build the Docker image) and rerun the pipeline.",
  },
  "queue.game-collision": {
    category: "queue",
    title: "Two different ROMs map to the same game id",
    action: "Rename one ROM or adjust `games-configs` so each ROM gets a unique `extracted/<game>/`.",
  },
};

function isCauseCategory(value: string): value is QualityCauseCategory {
  return (QUALITY_PASSPORT_CAUSE_CATEGORIES as readonly string[]).includes(value);
}

function gradeRank(grade: QualityGrade): number {
  return QUALITY_PASSPORT_GRADES.indexOf(grade);
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeDetail(raw: string): string {
  let text = redactQualityPaths(raw.replace(/\r?\n/g, " "));
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length === 0) return "unknown error";
  return text.length > 1024 ? `${text.slice(0, 1021)}...` : text;
}

/** Нормализация текста ошибки для стабильного ключа кластера (без путей/адресов/чисел). */
export function normalizeQualityErrorText(raw: string): string {
  let text = sanitizeDetail(raw).toLowerCase();
  text = text.replace(/0x[0-9a-f]+/g, "0x?");
  text = text.replace(/\b[0-9a-f]{8,}\b/g, "<hash>");
  text = text.replace(/\b\d+\b/g, "#");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length === 0) text = "unknown error";
  return text.length > 200 ? text.slice(0, 200) : text;
}

function slugifyCauseSegment(value: string, maxLength: number): string {
  const cleaned = value
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const limited = cleaned.slice(0, maxLength).replace(/-+$/g, "");
  return limited.length > 0 ? limited : "error";
}

function truncateText(raw: string, maxLength: number): string {
  const text = sanitizeDetail(raw);
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(1, maxLength - 3))}...`;
}

function makeCause(
  id: string,
  category: QualityCauseCategory,
  title: string,
  detail: string,
): { id: string; category: QualityCauseCategory; title: string; detail: string } {
  return {
    id,
    category,
    title: truncateText(title, 200),
    detail: truncateText(detail, 1024),
  };
}

function fixedCause(id: string, detail: string): { id: string; category: QualityCauseCategory; title: string; detail: string } {
  const definition = FIXED_CAUSES[id];
  if (!definition) {
    return makeCause(id, "other", id, detail);
  }
  return makeCause(id, definition.category, definition.title, detail);
}

export function qualityCauseAction(causeId: string, category: QualityCauseCategory): string {
  const fixed = FIXED_CAUSES[causeId];
  if (fixed) return fixed.action;
  if (causeId.startsWith("corpus.fatal-stop.")) {
    const reason = causeId.slice("corpus.fatal-stop.".length);
    return `Investigate M68k stop '${reason}' (exceptions/instructions) for affected ROMs and rerun the corpus.`;
  }
  switch (category) {
    case "corpus":
      return "Investigate the corpus stage failure/detection for affected ROMs and rerun the corpus.";
    case "core":
      return "Fix exact-core extraction/linking and rerun `recompile --link`.";
    case "remake":
      return "Fix Remake Pack extraction/export and rerun `extract-all`.";
    case "semantic":
      return "Fix lifted program/rules/markup/coverage generation and rerun extraction.";
    case "oracle":
      return "Run/verify exact-copy equivalence against the oracle and fix divergences.";
    case "io":
      return "Fix ROM/input reading for affected entries and rerun.";
    case "emulator":
      return "Fix emulator/CPU coverage for this error and rerun the corpus.";
    case "tool":
      return "Fix the missing tool/environment dependency and rerun the pipeline.";
    case "queue":
      return "Fix the queue configuration/collision and rerun `process-all`.";
    default:
      return "Investigate the clustered error for affected ROMs and rerun the corpus.";
  }
}

/**
 * Классифицирует произвольный текст ошибки в стабильную причину.
 * Одинаковый нормализованный текст (без путей/чисел/хэшей) даёт один и тот же cause id.
 */
export function classifyQualityErrorCause(
  categoryHint: "io" | "emulator" | "queue" | "other" = "other",
  raw: string,
): { id: string; category: QualityCauseCategory; title: string; detail: string } {
  const detail = sanitizeDetail(raw);
  const normalized = normalizeQualityErrorText(raw);
  const lower = normalized;

  const known: Array<[RegExp, string]> = [
    [/radare2|(?:^|[^a-z0-9])r2(?:[^a-z0-9]|$).*not (?:found|installed|recognized|available)|r2 command|spawn r2/, "tool.r2-missing"],
    [/game id collision/, "queue.game-collision"],
    [/rom file is empty|rom bytes are missing or empty|empty rom/, "io.empty-rom"],
    [/rom file is too large|too large/, "io.rom-too-large"],
    [/invalid json|unexpected token|unexpected end of json|json parse/, "io.invalid-json"],
    [/eacces|eperm|permission denied|access is denied/, "io.permission-denied"],
  ];
  for (const [pattern, id] of known) {
    if (pattern.test(lower)) return fixedCause(id, detail);
  }
  if (/enoent|no such file|not found/.test(lower)) return fixedCause("io.not-found", detail);

  const category: QualityCauseCategory = categoryHint;
  const slug = slugifyCauseSegment(normalized, 40);
  const hash8 = sha256Hex(normalized).slice(0, 8);
  const id = `${category}.${slug}.${hash8}`;
  const title = normalized.length > 120 ? `${normalized.slice(0, 117)}...` : normalized;
  return makeCause(id, category, title, detail);
}

function dedupeAndSortCauses(
  causes: ReadonlyArray<{ id: string; category: QualityCauseCategory; title: string; detail: string }>,
): Array<{ id: string; category: QualityCauseCategory; title: string; detail: string }> {
  const sorted = [...causes].sort((a, b) => compareNames(a.id, b.id) || compareNames(a.detail, b.detail));
  const seen = new Set<string>();
  const out: typeof sorted = [];
  for (const cause of sorted) {
    if (seen.has(cause.id)) continue;
    seen.add(cause.id);
    out.push(cause);
    if (out.length >= QUALITY_PASSPORT_MAX_CAUSES_PER_ENTRY) break;
  }
  return out;
}

function corpusCauseFromEvidence(corpus: QualityPassportCorpusEvidence): ReturnType<typeof makeCause> | null {
  const failure = corpus.failure;
  if (corpus.highest === "gameplay" && failure === null) return null;
  if (failure === null) {
    if (corpus.highest === "failed") return fixedCause("corpus.failed", "corpus did not start");
    return fixedCause("corpus.no-gameplay", "corpus did not reach gameplay");
  }
  switch (failure.category) {
    case "fatal-stop": {
      const explicit = /^[a-z0-9-]+$/i.test(failure.detail.trim()) ? failure.detail.trim().toLowerCase() : null;
      const matched = explicit ?? /stop\s+([a-z0-9-]+)/i.exec(failure.detail)?.[1]?.toLowerCase() ?? null;
      const reason = matched && /^[a-z0-9][a-z0-9-]*$/.test(matched) ? matched : "unknown";
      return makeCause(
        `corpus.fatal-stop.${reason}`,
        "corpus",
        `Corpus stopped: fatal-stop (${reason})`,
        failure.detail,
      );
    }
    case "step-limit":
      return fixedCause("corpus.step-limit", failure.detail);
    case "no-display":
      return fixedCause("corpus.no-display", failure.detail);
    case "no-menu":
      return fixedCause("corpus.no-menu", failure.detail);
    case "no-gameplay":
      return fixedCause("corpus.no-gameplay", failure.detail);
    case "read-error":
      return classifyQualityErrorCause("io", failure.detail);
    case "emulator-error":
      return classifyQualityErrorCause("emulator", failure.detail);
  }
}

function rawCausesForEvidence(evidence: QualityPassportEvidence): {
  corpusCause: ReturnType<typeof makeCause> | null;
  core: ReturnType<typeof makeCause>[];
  remake: ReturnType<typeof makeCause>[];
  semantic: ReturnType<typeof makeCause>[];
  verify: ReturnType<typeof makeCause>[];
} {
  const { artifacts } = evidence;
  const corpusCause = corpusCauseFromEvidence(evidence.corpus);

  const core: ReturnType<typeof makeCause>[] = [];
  const coreError = artifacts.core.error;
  if (coreError !== null && (!artifacts.core.exactCore || !artifacts.core.linkedCore)) {
    core.push(fixedCause("core.invalid", coreError));
  } else if (!artifacts.core.exactCore && !artifacts.core.linkedCore) {
    core.push(fixedCause("core.missing", "core/exact-core.json and core/linked-core.json are missing"));
  } else {
    if (!artifacts.core.exactCore) {
      core.push(fixedCause("core.exact-core-missing", coreError ?? "core/exact-core.json is missing or invalid"));
    }
    if (!artifacts.core.linkedCore) {
      core.push(fixedCause("core.linked-core-missing", coreError ?? "core/linked-core.json is missing or invalid"));
    }
    if (artifacts.core.exactCore && artifacts.core.linkedCore && !artifacts.core.coherent) {
      core.push(fixedCause("core.incoherent", "exact-core.json does not reference the current linked-core.json"));
    }
    if (!artifacts.core.wasm) {
      core.push(fixedCause("core.wasm-missing", "WASM module referenced by linked-core files.wasm is missing"));
    }
    if (!artifacts.core.romImage) {
      core.push(fixedCause("core.rom-image-missing", "ROM image referenced by exact-core files.romImage is missing"));
    }
    if (coreError !== null && artifacts.core.exactCore && artifacts.core.linkedCore) {
      core.push(fixedCause("core.invalid", coreError));
    }
  }

  const remake: ReturnType<typeof makeCause>[] = [];
  if (!artifacts.remake.present) {
    remake.push(fixedCause("remake.missing", "remake/pack.json is missing"));
  } else if (!artifacts.remake.valid) {
    remake.push(fixedCause("remake.invalid", artifacts.remake.error ?? "remake/pack.json is invalid"));
  } else if (artifacts.remake.scenes === 0 || artifacts.remake.assets === 0) {
    remake.push(
      fixedCause(
        "remake.incomplete",
        `remake/pack.json has scenes=${artifacts.remake.scenes}, assets=${artifacts.remake.assets}`,
      ),
    );
  }

  const semantic: ReturnType<typeof makeCause>[] = [];
  if (!artifacts.lifted.present) semantic.push(fixedCause("semantic.lifted-missing", "lifted/lifted-program.json is missing"));
  else if (!artifacts.lifted.valid) semantic.push(fixedCause("semantic.lifted-invalid", artifacts.lifted.error ?? "lifted/lifted-program.json is invalid"));
  if (!artifacts.generatedRules.present) semantic.push(fixedCause("semantic.rules-missing", "gameplay/generated-rules.json is missing"));
  else if (!artifacts.generatedRules.valid) semantic.push(fixedCause("semantic.rules-invalid", artifacts.generatedRules.error ?? "gameplay/generated-rules.json is invalid"));
  if (!artifacts.markup.present) semantic.push(fixedCause("semantic.markup-missing", "analysis/mutability_markup.json is missing"));
  else if (!artifacts.markup.valid) semantic.push(fixedCause("semantic.markup-invalid", artifacts.markup.error ?? "analysis/mutability_markup.json is invalid"));
  if (!artifacts.semanticCoverage.present) {
    semantic.push(fixedCause("semantic.coverage-missing", "analysis/semantic-coverage.json is missing"));
  } else if (!artifacts.semanticCoverage.valid) {
    semantic.push(fixedCause("semantic.coverage-invalid", artifacts.semanticCoverage.error ?? "analysis/semantic-coverage.json is invalid"));
  } else if (!artifacts.semanticCoverage.complete) {
    const share = artifacts.semanticCoverage.share;
    semantic.push(
      fixedCause(
        "semantic.coverage-incomplete",
        share === null ? "semantic coverage is incomplete" : `semantic coverage share is ${share}`,
      ),
    );
  }

  const verify: ReturnType<typeof makeCause>[] = [];
  const oracle = evidence.corpus.oracle;
  let oracleVerified = false;
  if (oracle !== null) {
    const frameDiverged = oracle.framesMatched < oracle.framesCompared;
    const ramDiverged = oracle.ramDifferingBytes > 0;
    const audioDiverged = !oracle.audioEqual;
    if (!frameDiverged && !ramDiverged && !audioDiverged) {
      oracleVerified = true;
    } else {
      if (frameDiverged) {
        verify.push(
          fixedCause(
            "oracle.frame-divergence",
            `oracle matched ${oracle.framesMatched}/${oracle.framesCompared} frames`,
          ),
        );
      }
      if (ramDiverged) {
        verify.push(
          fixedCause("oracle.ram-divergence", `oracle RAM differs by ${oracle.ramDifferingBytes} bytes`),
        );
      }
      if (audioDiverged) {
        verify.push(fixedCause("oracle.audio-divergence", "oracle audio is not equal"));
      }
    }
  }
  if (!oracleVerified) {
    const equivalence = artifacts.equivalence;
    if (equivalence.present) {
      if (!equivalence.valid) {
        verify.push(fixedCause("oracle.equivalence-invalid", equivalence.error ?? "analysis/equivalence.json is invalid"));
      } else if (equivalence.fullyEquivalent) {
        // Валидный equivalence точного ядра подтверждает точную копию даже при расхождении
        // эмулятора M68kState с оракулом: документация обещает «оракул ИЛИ equivalence».
        verify.length = 0;
      } else {
        const before = verify.length;
        if (equivalence.framesMatched < equivalence.framesCompared) {
          verify.push(
            fixedCause(
              "oracle.frame-divergence",
              `equivalence matched ${equivalence.framesMatched}/${equivalence.framesCompared} frames`,
            ),
          );
        }
        if (equivalence.ramMatched < equivalence.ramCompared) {
          verify.push(
            fixedCause(
              "oracle.ram-divergence",
              `equivalence matched ${equivalence.ramMatched}/${equivalence.ramCompared} RAM snapshots`,
            ),
          );
        }
        if (equivalence.audioCompared > 0 && equivalence.audioMatched < equivalence.audioCompared) {
          verify.push(
            fixedCause(
              "oracle.audio-divergence",
              `equivalence audio equal ${equivalence.audioMatched}/${equivalence.audioCompared}`,
            ),
          );
        }
        if (verify.length === before) {
          verify.push(fixedCause("oracle.equivalence-incomplete", "equivalence report is not fully equivalent"));
        }
      }
    } else if (verify.length === 0) {
      verify.push(fixedCause("oracle.unverified", "no oracle comparison or equivalence report is available"));
    }
  }

  return { corpusCause, core, remake, semantic, verify };
}

interface EvaluatedGrade {
  grade: QualityGrade;
  causes: Array<{ id: string; category: QualityCauseCategory; title: string; detail: string }>;
}

function evaluateEvidenceGrade(
  evidence: QualityPassportEvidence,
  extraCauses: ReadonlyArray<{ id: string; category: QualityCauseCategory; title: string; detail: string }>,
  ignored: ReadonlySet<string>,
): EvaluatedGrade {
  const raw = rawCausesForEvidence(evidence);
  const keep = (causes: ReadonlyArray<{ id: string; category: QualityCauseCategory; title: string; detail: string }>) =>
    causes.filter((cause) => !ignored.has(cause.id));
  const core = keep(raw.core);
  const remake = keep(raw.remake);
  const semantic = keep(raw.semantic);
  const verify = keep(raw.verify);
  const extra = keep(extraCauses);
  const corpusIgnored = raw.corpusCause !== null && ignored.has(raw.corpusCause.id);
  const remainingCorpus = raw.corpusCause && !corpusIgnored ? raw.corpusCause : null;

  const gameplayGrade = (): QualityGrade => {
    if (core.length > 0 || remake.length > 0) return "C";
    if (semantic.length > 0 || verify.length > 0) return "B";
    return "A";
  };

  let grade: QualityGrade;
  if (corpusIgnored) {
    grade = gameplayGrade();
  } else if (evidence.corpus.highest === "failed") {
    grade = "D";
  } else if (
    evidence.corpus.highest === "starts" &&
    evidence.corpus.failure?.category === "no-display"
  ) {
    grade = "D";
  } else if (evidence.corpus.highest !== "gameplay") {
    grade = "C";
  } else {
    grade = gameplayGrade();
  }

  const causes = dedupeAndSortCauses([
    ...(remainingCorpus ? [remainingCorpus] : []),
    ...core,
    ...remake,
    ...semantic,
    ...verify,
    ...extra,
  ]);
  return { grade, causes };
}

export function qualityPassportEvidenceFromCorpus(
  corpus: CorpusEntryReport,
  artifacts: QualityPassportArtifacts,
): QualityPassportEvidence {
  return {
    corpus: {
      stopReason: corpus.emulator?.stopReason ?? "step-limit",
      halted: corpus.emulator?.halted ?? false,
      frames: corpus.emulator?.frames ?? 0,
      steps: corpus.emulator?.steps ?? 0,
      highest: corpus.milestones.highest,
      failure: corpus.failure
        ? { category: corpus.failure.category, detail: truncateText(corpus.failure.detail, 1024) }
        : null,
      oracle: corpus.oracle
        ? {
            framesMatched: corpus.oracle.framesMatched,
            framesCompared: corpus.oracle.framesCompared,
            ramDifferingBytes: corpus.oracle.ramDifferingBytes,
            audioEqual: corpus.oracle.audioEqual,
          }
        : null,
    },
    artifacts,
  };
}

export interface QualityPassportEntryInput {
  id: string;
  title?: string;
  kind: CorpusKind;
  game: string | null;
  rom: { size: number; sha256: string; path?: string };
  warnings?: string[];
  evidence: QualityPassportEvidence;
  pipelineError?: string | null;
}

export function buildQualityPassportEntry(input: QualityPassportEntryInput): QualityPassportEntry {
  const { evidence } = input;
  const extraCauses: Array<{ id: string; category: QualityCauseCategory; title: string; detail: string }> = [];
  if (typeof input.pipelineError === "string" && input.pipelineError.trim().length > 0) {
    extraCauses.push(classifyQualityErrorCause("other", input.pipelineError));
  }
  const evaluation = evaluateEvidenceGrade(evidence, extraCauses, new Set());
  const raw = rawCausesForEvidence(evidence);

  const corpus = evidence.corpus;
  const artifacts = evidence.artifacts;
  const starts = corpus.highest !== "failed";
  const menu = corpus.highest === "menu" || corpus.highest === "gameplay";
  const gameplay = corpus.highest === "gameplay";
  const coreOk = raw.core.length === 0;
  const remakeOk = raw.remake.length === 0;
  const semanticOk = raw.semantic.length === 0;
  const verifyOk = raw.verify.length === 0;

  const checkDetail = (text: string): string => truncateText(text, 512);
  const failureDetail = corpus.failure?.detail ?? "";
  const checks: QualityPassportCheck[] = [
    {
      id: "corpus.starts",
      name: "Corpus reaches start (executes without fatal stop)",
      status: starts ? "pass" : "fail",
      ...(starts ? {} : { detail: checkDetail(failureDetail || "corpus did not start") }),
    },
    {
      id: "corpus.menu",
      name: "Corpus reaches menu/title (stable visible screen or input response)",
      status: menu ? "pass" : starts ? "fail" : "skip",
      ...(menu ? {} : { detail: checkDetail(failureDetail || "menu not detected") }),
    },
    {
      id: "corpus.gameplay",
      name: "Corpus reaches sustained gameplay",
      status: gameplay ? "pass" : menu ? "fail" : "skip",
      ...(gameplay ? {} : { detail: checkDetail(failureDetail || "gameplay not detected") }),
    },
    {
      id: "corpus.display",
      name: "Visible VDP display",
      status: corpus.failure?.category === "no-display" ? "fail" : starts ? "pass" : "skip",
      ...(corpus.failure?.category === "no-display" ? { detail: checkDetail(corpus.failure.detail) } : {}),
    },
    {
      id: "core.present",
      name: "Exact core artifacts complete and coherent",
      status: coreOk ? "pass" : "fail",
      ...(coreOk ? {} : { detail: checkDetail(raw.core.map((cause) => cause.id).join(", ")) }),
    },
    {
      id: "remake.present",
      name: "Remake Pack present, valid and playable (scenes + assets)",
      status: remakeOk ? "pass" : "fail",
      ...(remakeOk ? {} : { detail: checkDetail(raw.remake.map((cause) => cause.id).join(", ")) }),
    },
    {
      id: "semantic.complete",
      name: "Lifted program, rules, markup and semantic coverage complete",
      status: semanticOk ? "pass" : "fail",
      ...(semanticOk ? {} : { detail: checkDetail(raw.semantic.map((cause) => cause.id).join(", ")) }),
    },
    {
      id: "verification.exact-copy",
      name: "Exact copy verified against the oracle (frames/RAM/audio)",
      status: verifyOk
        ? "pass"
        : raw.verify.length === 1 && raw.verify[0]!.id === "oracle.unverified"
          ? "skip"
          : "fail",
      ...(verifyOk ? {} : { detail: checkDetail(raw.verify.map((cause) => cause.id).join(", ")) }),
    },
  ];

  const capabilities: Record<string, boolean> = {
    starts,
    menu,
    gameplay,
    exactCore: coreOk,
    remakePack: remakeOk,
    liftedProgram: artifacts.lifted.valid,
    generatedRules: artifacts.generatedRules.valid,
    mutabilityMarkup: artifacts.markup.valid,
    semanticCoverage: artifacts.semanticCoverage.valid && artifacts.semanticCoverage.complete,
    verifiedExactCopy: verifyOk,
  };

  const metrics: Record<string, number> = {
    corpusFrames: corpus.frames,
    corpusSteps: corpus.steps,
    coreFunctions: artifacts.core.functions,
    remakeScenes: artifacts.remake.scenes,
    remakeLevels: artifacts.remake.levels,
    remakeAssets: artifacts.remake.assets,
    remakeFunctions: artifacts.remake.functions,
    liftedFunctions: artifacts.lifted.functions,
    semanticShare: artifacts.semanticCoverage.share ?? 0,
    oracleFramesCompared: corpus.oracle?.framesCompared ?? 0,
    oracleFramesMatched: corpus.oracle?.framesMatched ?? 0,
    equivalenceFramesCompared: artifacts.equivalence.framesCompared,
    equivalenceFramesMatched: artifacts.equivalence.framesMatched,
  };

  const warnings = (input.warnings ?? [])
    .filter((warning) => typeof warning === "string" && warning.trim().length > 0)
    .slice(0, 256)
    .map((warning) => truncateText(warning, 1024));

  const base = {
    id: input.id,
    ...(input.title !== undefined ? { title: truncateText(input.title, 256) } : {}),
    kind: input.kind,
    game: input.game,
    rom: {
      size: input.rom.size,
      sha256: input.rom.sha256,
      ...(input.rom.path !== undefined ? { path: input.rom.path } : {}),
    },
    grade: evaluation.grade,
    score: QUALITY_PASSPORT_SCORE_BY_GRADE[evaluation.grade],
    capabilities,
    metrics,
    checks,
    causes: evaluation.causes,
    gaps: evaluation.causes.map((cause) => truncateText(`${cause.id}: ${cause.detail}`, 1024)),
    warnings,
    evidence,
  };
  const contentHash = computeQualityPassportEntryHash(base);
  return { ...base, contentHash };
}

export function buildQualityClusters(entries: readonly QualityPassportEntry[]): QualityPassportCluster[] {
  const byCause = new Map<
    string,
    {
      causes: Array<{ cause: QualityPassportEntry["causes"][number]; entry: QualityPassportEntry }>;
    }
  >();
  for (const entry of entries) {
    for (const cause of entry.causes) {
      const bucket = byCause.get(cause.id) ?? { causes: [] };
      bucket.causes.push({ cause, entry });
      byCause.set(cause.id, bucket);
    }
  }
  const clusters: QualityPassportCluster[] = [];
  for (const [id, bucket] of byCause) {
    const sorted = [...bucket.causes].sort((a, b) => compareNames(a.entry.id, b.entry.id));
    const first = sorted[0]!;
    const grades: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
    for (const item of sorted) grades[item.entry.grade]++;
    clusters.push({
      id,
      category: first.cause.category,
      title: first.cause.title,
      detail: first.cause.detail,
      entryCount: sorted.length,
      entries: sorted.map((item) => item.entry.id),
      grades,
    });
  }
  clusters.sort((a, b) => compareNames(a.id, b.id));
  return clusters;
}

function extraCausesFromEntry(entry: QualityPassportEntry): Array<{
  id: string;
  category: QualityCauseCategory;
  title: string;
  detail: string;
}> {
  const raw = rawCausesForEvidence(entry.evidence);
  const knownIds = new Set<string>([
    ...(raw.corpusCause ? [raw.corpusCause.id] : []),
    ...raw.core.map((cause) => cause.id),
    ...raw.remake.map((cause) => cause.id),
    ...raw.semantic.map((cause) => cause.id),
    ...raw.verify.map((cause) => cause.id),
  ]);
  return entry.causes.filter((cause) => !knownIds.has(cause.id));
}

function buildImprovementQueue(
  entries: readonly QualityPassportEntry[],
  clusters: readonly QualityPassportCluster[],
): QualityPassportQueueItem[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const prelim: Array<Omit<QualityPassportQueueItem, "rank">> = [];
  for (const cluster of clusters) {
    const affected = cluster.entries.map((id) => byId.get(id)).filter((entry): entry is QualityPassportEntry => entry !== undefined);
    const expectedChanges: QualityPassportQueueItem["expectedChanges"] = [];
    let bestRank = QUALITY_PASSPORT_GRADES.length - 1;
    for (const entry of affected) {
      const potential = evaluateEvidenceGrade(entry.evidence, extraCausesFromEntry(entry), new Set([cluster.id])).grade;
      bestRank = Math.min(bestRank, gradeRank(potential));
      if (gradeRank(potential) < gradeRank(entry.grade)) {
        expectedChanges.push({ entryId: entry.id, game: entry.game, from: entry.grade, to: potential });
      }
    }
    expectedChanges.sort((a, b) => compareNames(a.entryId, b.entryId));
    prelim.push({
      causeId: cluster.id,
      category: cluster.category,
      title: cluster.title,
      action: qualityCauseAction(cluster.id, cluster.category),
      affectedEntries: [...cluster.entries],
      improvingEntries: expectedChanges.length,
      affectedGrades: { ...cluster.grades },
      potentialBestGrade: QUALITY_PASSPORT_GRADES[bestRank]!,
      expectedChanges,
    });
  }
  prelim.sort(
    (a, b) =>
      b.improvingEntries - a.improvingEntries ||
      b.affectedEntries.length - a.affectedEntries.length ||
      gradeRank(a.potentialBestGrade) - gradeRank(b.potentialBestGrade) ||
      compareNames(a.causeId, b.causeId),
  );
  return prelim.map((item, index) => ({ rank: index + 1, ...item }));
}

function summarizeEntries(entries: readonly QualityPassportEntry[]): QualityPassportSummary {
  const byGrade: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
  let entriesWithCauses = 0;
  for (const entry of entries) {
    byGrade[entry.grade]++;
    if (entry.causes.length > 0) entriesWithCauses++;
  }
  const averageScore =
    entries.length === 0 ? 0 : roundScore(entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length);
  return {
    total: entries.length,
    byGrade,
    averageScore,
    entriesWithCauses,
    openCauses: 0,
    queueItems: 0,
  };
}

function historyEntryFromReport(
  run: number,
  reason: QualityPassportRerunReason,
  fingerprint: string,
  toolVersion: string,
  improvement: string | null,
  entries: readonly QualityPassportEntry[],
  clusters: readonly QualityPassportCluster[],
): QualityPassportHistoryEntry {
  return {
    run,
    fingerprint,
    toolVersion,
    improvement,
    reason,
    summary: {
      total: entries.length,
      byGrade: summarizeEntries(entries).byGrade,
      openCauses: clusters.length,
    },
    entries: [...entries]
      .sort((a, b) => compareNames(a.id, b.id))
      .map((entry) => ({
        id: entry.id,
        game: entry.game,
        grade: entry.grade,
        score: entry.score,
        contentHash: entry.contentHash,
      })),
    openCauses: clusters.map((cluster) => cluster.id),
  };
}

function computeChanges(
  previous: QualityPassportHistoryEntry,
  current: QualityPassportHistoryEntry,
): QualityPassportChanges {
  const prevEntries = new Map(previous.entries.map((entry) => [entry.id, entry]));
  const curEntries = new Map(current.entries.map((entry) => [entry.id, entry]));
  const gradeImproved: QualityPassportChanges["gradeImproved"] = [];
  const gradeRegressed: QualityPassportChanges["gradeRegressed"] = [];
  for (const [id, currentEntry] of curEntries) {
    const previousEntry = prevEntries.get(id);
    if (!previousEntry) continue;
    if (gradeRank(currentEntry.grade) < gradeRank(previousEntry.grade)) {
      gradeImproved.push({ entryId: id, game: currentEntry.game, from: previousEntry.grade, to: currentEntry.grade });
    } else if (gradeRank(currentEntry.grade) > gradeRank(previousEntry.grade)) {
      gradeRegressed.push({ entryId: id, game: currentEntry.game, from: previousEntry.grade, to: currentEntry.grade });
    }
  }
  gradeImproved.sort((a, b) => compareNames(a.entryId, b.entryId));
  gradeRegressed.sort((a, b) => compareNames(a.entryId, b.entryId));
  const addedEntries = [...curEntries.keys()].filter((id) => !prevEntries.has(id)).sort(compareNames);
  const removedEntries = [...prevEntries.keys()].filter((id) => !curEntries.has(id)).sort(compareNames);
  const prevOpen = new Set(previous.openCauses);
  const curOpen = new Set(current.openCauses);
  const resolvedCauses = [...prevOpen].filter((id) => !curOpen.has(id)).sort(compareNames);
  const newCauses = [...curOpen].filter((id) => !prevOpen.has(id)).sort(compareNames);
  const stillOpenCauses = [...curOpen].filter((id) => prevOpen.has(id)).sort(compareNames);
  const byGradeDelta = {
    A: current.summary.byGrade.A - previous.summary.byGrade.A,
    B: current.summary.byGrade.B - previous.summary.byGrade.B,
    C: current.summary.byGrade.C - previous.summary.byGrade.C,
    D: current.summary.byGrade.D - previous.summary.byGrade.D,
  };
  return {
    fromRun: previous.run,
    fromFingerprint: previous.fingerprint,
    gradeImproved,
    gradeRegressed,
    addedEntries,
    removedEntries,
    resolvedCauses,
    newCauses,
    stillOpenCauses,
    byGradeDelta,
  };
}

export interface QualityPassportFingerprintInput {
  frames?: number;
  region?: "ntsc" | "pal";
  compareOracle?: boolean;
  maxSteps?: number;
  corpusDigest?: string;
  toolFingerprint?: string;
}

/**
 * Дайджест состава и содержимого корпуса: id, game, sha256 ROM (или хэш loadError).
 * Входит в fingerprint, поэтому добавление/удаление/замена ROM инвалидирует кэш
 * и автоматически запускает перепрогон корпуса.
 */
export function computeQualityPassportCorpusDigest(
  entries: ReadonlyArray<Pick<QualityPassportRunEntry, "id" | "game" | "rom" | "loadError" | "input">>,
): string {
  const items = entries
    .map((entry) => ({
      id: entry.id,
      game: entry.game,
      romSha256: entry.rom !== undefined ? sha256Hex(entry.rom) : "0".repeat(64),
      loadErrorSha256:
        entry.loadError !== undefined && entry.loadError.length > 0 ? sha256Hex(entry.loadError) : null,
      corpusInput: entry.input ?? null,
    }))
    .sort((a, b) => compareNames(a.id, b.id));
  return sha256Hex(canonicalJson(items));
}

export function computeQualityPassportFingerprint(input: QualityPassportFingerprintInput = {}): string {
  const frames = input.frames ?? DEFAULT_QUALITY_PASSPORT_FRAMES;
  const region = input.region ?? "ntsc";
  const compareOracle = input.compareOracle === true;
  const toolFingerprint = input.toolFingerprint?.trim() || "builtin";
  const maxSteps = input.maxSteps ?? null;
  const corpusDigest = input.corpusDigest ?? null;
  return sha256Hex(
    canonicalJson({
      format: "quality-passport-fingerprint",
      schemaVersion: QUALITY_PASSPORT_SCHEMA_VERSION,
      rulesVersion: QUALITY_PASSPORT_RULES_VERSION,
      sourceVersion: QUALITY_PASSPORT_SOURCE_VERSION,
      frames,
      region,
      compareOracle,
      maxSteps,
      corpusDigest,
      toolFingerprint,
    }),
  );
}

export type QualityPassportRerunDecisionReason = QualityPassportRerunReason | "cache";

export interface QualityPassportRerunDecision {
  rerun: boolean;
  reason: QualityPassportRerunDecisionReason;
}

export function decideQualityPassportRerun(
  previous: QualityPassportReport | null | undefined,
  options: { fingerprint: string; improvement?: string | null; forceRerun?: boolean },
): QualityPassportRerunDecision {
  if (!previous) return { rerun: true, reason: "initial" };
  if (options.forceRerun === true) return { rerun: true, reason: "force-rerun" };
  if (previous.rerun.fingerprint !== options.fingerprint) {
    return { rerun: true, reason: "fingerprint-changed" };
  }
  const improvement = normalizeImprovement(options.improvement);
  if (improvement !== null && improvement !== previous.rerun.improvement) {
    return { rerun: true, reason: "improvement" };
  }
  return { rerun: false, reason: "cache" };
}

const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

function normalizeImprovement(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new QualityPassportError("improvement must be a string or null");
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new QualityPassportError("improvement must be a non-empty string when provided");
  if (trimmed.length > 128) throw new QualityPassportError("improvement must be at most 128 characters");
  if (CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new QualityPassportError("improvement must not contain control characters");
  }
  return trimmed;
}

function normalizeToolFingerprint(value: string | undefined): string {
  const trimmed = (value ?? "builtin").trim();
  if (trimmed.length === 0) throw new QualityPassportError("toolFingerprint must be a non-empty string");
  if (trimmed.length > 128) throw new QualityPassportError("toolFingerprint must be at most 128 characters");
  if (CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new QualityPassportError("toolFingerprint must not contain control characters");
  }
  return trimmed;
}

export interface BuildQualityPassportReportOptions {
  entries: QualityPassportEntry[];
  frames: number;
  region: "ntsc" | "pal";
  compareOracle: boolean;
  toolFingerprint: string;
  fingerprint: string;
  reason: QualityPassportRerunReason;
  improvement?: string | null;
  previousReport?: QualityPassportReport | null;
  warnings?: string[];
}

export function buildQualityPassportReport(options: BuildQualityPassportReportOptions): QualityPassportReport {
  const entries = options.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new QualityPassportError("quality passport requires at least one entry");
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new QualityPassportError(`duplicate quality passport entry id: ${entry.id}`);
    seen.add(entry.id);
  }
  const improvement = normalizeImprovement(options.improvement);
  const toolFingerprint = normalizeToolFingerprint(options.toolFingerprint);
  const previous = options.previousReport ?? null;
  if (previous) validateQualityPassportReport(previous);

  const clusters = buildQualityClusters(entries);
  const queue = buildImprovementQueue(entries, clusters);
  const summary = summarizeEntries(entries);
  summary.openCauses = clusters.length;
  summary.queueItems = queue.length;

  const toolVersion = QUALITY_PASSPORT_SOURCE_VERSION;
  const previousHistory = previous?.rerun.history ?? [];
  const previousLast = previousHistory.length > 0 ? previousHistory[previousHistory.length - 1]! : null;
  const run = previousLast ? previousLast.run + 1 : 1;
  const reason: QualityPassportRerunReason = previousLast ? options.reason : "initial";
  const currentHistory = historyEntryFromReport(
    run,
    reason,
    options.fingerprint,
    toolVersion,
    improvement,
    entries,
    clusters,
  );
  const changes = previousLast ? computeChanges(previousLast, currentHistory) : null;
  const history = [...previousHistory, currentHistory].slice(-QUALITY_PASSPORT_MAX_HISTORY);

  const warnings = (options.warnings ?? [])
    .filter((warning) => typeof warning === "string" && warning.trim().length > 0)
    .slice(0, 256)
    .map((warning) => truncateText(warning, 512));

  const report = {
    schemaVersion: QUALITY_PASSPORT_SCHEMA_VERSION,
    format: "quality-passport" as const,
    source: { engine: QUALITY_PASSPORT_SOURCE_ENGINE, version: QUALITY_PASSPORT_SOURCE_VERSION },
    config: {
      frames: options.frames,
      region: options.region,
      compareOracle: options.compareOracle,
      rulesVersion: QUALITY_PASSPORT_RULES_VERSION,
      toolFingerprint,
    },
    summary,
    clusters,
    queue,
    entries,
    warnings,
    rerun: {
      fingerprint: options.fingerprint,
      toolVersion,
      improvement,
      reason,
      history,
      changes,
    },
  };
  return validateQualityPassportReport(report);
}

export interface QualityPassportRunEntry {
  id: string;
  title?: string;
  kind?: QualityPassportKind;
  romPath?: string;
  rom?: Uint8Array;
  loadError?: string;
  game: string | null;
  pipelineError?: string | null;
  /** Этап 20.2: сценарий ввода RetroPad из `games-configs/<game>.json` (`corpus.input`). */
  input?: unknown;
}

export interface QualityPassportRunOptions {
  workspaceRoot?: string;
  entries: QualityPassportRunEntry[];
  frames?: number;
  region?: "ntsc" | "pal";
  maxSteps?: number;
  compareOracle?: boolean;
  useCache?: boolean;
  cacheDir?: string;
  toolFingerprint?: string;
  improvement?: string | null;
  previousReport?: QualityPassportReport | null;
  forceRerun?: boolean;
}

export interface QualityPassportRunDependencies {
  runCorpus?: typeof runCorpus;
  collectArtifacts?: (info: {
    game: string;
    romSha256: string;
    entryId: string;
  }) => Promise<QualityPassportArtifacts> | QualityPassportArtifacts;
}

export const QUALITY_PASSPORT_MAX_CORPUS_INPUT_EVENTS = 4096;

/**
 * Сценарий ввода из конфига игры может содержать события за пределами
 * окна `--frames` (например, Start на титуле Sonic на 540-м кадре при
 * дефолтных 240): такие события отбрасываются, чтобы короткий прогон
 * оставался валидным. Схема, типы и размер сценария проверяются до
 * fingerprint/canonicalJson, чтобы битый `corpus.input` не ронял прогон
 * неожиданным образом и не раздувал digest.
 */
function normalizeCorpusInput(
  input: unknown,
  frames: number,
  entryId: string,
): ReturnType<typeof parseOracleInputScript> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new QualityPassportError(`entry ${entryId}: corpus.input must be an object`);
  }
  const record = input as Record<string, unknown>;
  if (!Array.isArray(record.events)) {
    throw new QualityPassportError(`entry ${entryId}: corpus.input.events must be an array`);
  }
  if (record.events.length > QUALITY_PASSPORT_MAX_CORPUS_INPUT_EVENTS) {
    throw new QualityPassportError(
      `entry ${entryId}: corpus.input.events exceeds ${QUALITY_PASSPORT_MAX_CORPUS_INPUT_EVENTS} events`,
    );
  }
  const events = record.events.filter((event) => {
    if (event === null || typeof event !== "object") return true;
    const frame = (event as Record<string, unknown>).frame;
    return typeof frame !== "number" || frame < frames;
  });
  try {
    return parseOracleInputScript({ ...record, events });
  } catch (error) {
    throw new QualityPassportError(
      `entry ${entryId}: invalid corpus.input: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export interface QualityPassportRunResult {
  report: QualityPassportReport;
  rerun: boolean;
  reason: QualityPassportRerunDecisionReason;
  fingerprint: string;
}

export async function runQualityPassport(
  options: QualityPassportRunOptions,
  deps: QualityPassportRunDependencies = {},
): Promise<QualityPassportRunResult> {
  if (!Array.isArray(options.entries) || options.entries.length === 0) {
    throw new QualityPassportError("quality passport requires at least one entry");
  }
  const frames = options.frames ?? DEFAULT_QUALITY_PASSPORT_FRAMES;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CORPUS_FRAMES || frames > QUALITY_PASSPORT_MAX_FRAMES) {
    throw new QualityPassportError(`frames must be an integer in 1..${QUALITY_PASSPORT_MAX_FRAMES}`);
  }
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new QualityPassportError("region must be 'ntsc' or 'pal'");
  }
  const compareOracle = options.compareOracle === true;
  const toolFingerprint = normalizeToolFingerprint(options.toolFingerprint);
  const improvement = normalizeImprovement(options.improvement);

  // Дубли id проверяются до решения о кэше; прошлый отчёт валидируется до обращения к его полям.
  const seenIds = new Set<string>();
  for (const entry of options.entries) {
    if (seenIds.has(entry.id)) throw new QualityPassportError(`duplicate passport entry id: ${entry.id}`);
    seenIds.add(entry.id);
  }
  if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)) {
    throw new QualityPassportError("maxSteps must be a positive integer when provided");
  }
  const previous = options.previousReport ?? null;
  if (previous) {
    try {
      validateQualityPassportReport(previous);
    } catch (error) {
      throw new QualityPassportError(
        `previousReport is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const effectiveEntries = options.entries.map((entry) =>
    entry.input !== undefined
      ? { ...entry, input: normalizeCorpusInput(entry.input, frames, entry.id) }
      : entry,
  );
  const corpusDigest = computeQualityPassportCorpusDigest(effectiveEntries);
  const fingerprint = computeQualityPassportFingerprint({
    frames,
    region,
    compareOracle,
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    corpusDigest,
    toolFingerprint,
  });
  const decision = decideQualityPassportRerun(previous, {
    fingerprint,
    improvement,
    ...(options.forceRerun !== undefined ? { forceRerun: options.forceRerun } : {}),
  });
  if (!decision.rerun && previous) {
    return { report: previous, rerun: false, reason: "cache", fingerprint };
  }

  const corpusEntries: CorpusEntry[] = effectiveEntries.map((entry) => ({
    id: entry.id,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    kind: entry.kind ?? "local",
    ...(entry.romPath !== undefined ? { romPath: entry.romPath } : {}),
    ...(entry.rom !== undefined ? { rom: entry.rom } : {}),
    ...(entry.loadError !== undefined ? { loadError: entry.loadError } : {}),
    ...(entry.input !== undefined ? { input: entry.input } : {}),
  }));
  const runCorpusDep = deps.runCorpus ?? runCorpus;
  const corpusReport = await runCorpusDep({
    entries: corpusEntries,
    frames,
    region,
    compareOracle,
    useCache: options.useCache ?? true,
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
  });
  const corpusById = new Map(corpusReport.entries.map((entry) => [entry.id, entry]));
  const evaluated: QualityPassportEntry[] = [];
  for (const inputEntry of options.entries) {
    const corpusEntry = corpusById.get(inputEntry.id);
    if (!corpusEntry) throw new QualityPassportError(`corpus report is missing entry ${inputEntry.id}`);
    const game = inputEntry.game;
    let artifacts = createEmptyQualityPassportArtifacts();
    if (game !== null && inputEntry.rom !== undefined && inputEntry.loadError === undefined) {
      if (deps.collectArtifacts) {
        artifacts = await deps.collectArtifacts({
          game,
          romSha256: corpusEntry.rom.sha256,
          entryId: inputEntry.id,
        });
      } else if (options.workspaceRoot !== undefined) {
        artifacts = await collectQualityPassportArtifacts({
          workspaceRoot: options.workspaceRoot,
          game,
          romSha256: corpusEntry.rom.sha256,
        });
      }
    }
    evaluated.push(
      buildQualityPassportEntry({
        id: corpusEntry.id,
        ...(corpusEntry.title !== undefined ? { title: corpusEntry.title } : {}),
        kind: corpusEntry.kind,
        game,
        rom: {
          size: corpusEntry.rom.size,
          sha256: corpusEntry.rom.sha256,
          ...(corpusEntry.rom.path !== undefined ? { path: corpusEntry.rom.path } : {}),
        },
        warnings: corpusEntry.warnings,
        evidence: qualityPassportEvidenceFromCorpus(corpusEntry, artifacts),
        pipelineError: inputEntry.pipelineError ?? null,
      }),
    );
  }

  const report = buildQualityPassportReport({
    entries: evaluated,
    frames,
    region,
    compareOracle,
    toolFingerprint,
    fingerprint,
    reason: decision.reason === "cache" ? "initial" : decision.reason,
    improvement,
    previousReport: previous,
    warnings: corpusReport.warnings,
  });
  return {
    report,
    rerun: true,
    reason: decision.reason === "cache" ? "initial" : decision.reason,
    fingerprint,
  };
}
