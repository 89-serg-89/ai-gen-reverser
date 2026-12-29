// Этап 15.3: отчёт о проверке/миграции версий контрактов (`contract-migrations` v1).
// Браузерно-безопасная zod-схема с проверкой сводки и последовательности шагов.

import { z } from "zod";
import {
  CONTRACT_REGISTRY_VERSION,
  contractRegistryFingerprint,
  getContractDescriptor,
} from "./contract-versions.js";

export const CONTRACT_MIGRATIONS_SCHEMA_VERSION = 1 as const;
export const CONTRACT_MIGRATIONS_FORMAT = "contract-migrations" as const;
export const CONTRACT_MIGRATIONS_SOURCE_ENGINE = "ai-gen-reverser" as const;
export const CONTRACT_MIGRATIONS_SOURCE_VERSION = "0.1.0";

export const CONTRACT_MIGRATION_ENTRY_STATUSES = [
  "current",
  "migrated",
  "would-migrate",
  "unsupported",
  "invalid",
  "skipped",
] as const;
export type ContractMigrationEntryStatus = (typeof CONTRACT_MIGRATION_ENTRY_STATUSES)[number];

export const CONTRACT_MIGRATIONS_MAX_ENTRIES = 20_000;
export const CONTRACT_MIGRATIONS_MAX_WARNINGS = 256;
export const CONTRACT_MIGRATIONS_MAX_STEPS = 64;
export const CONTRACT_MIGRATIONS_MAX_STRING = 512;

export class ContractMigrationsValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid contract-migrations report: ${issues.join("; ")}`);
    this.name = "ContractMigrationsValidationError";
    this.issues = issues;
  }
}

export interface ContractMigrationStep {
  fromVersion: number;
  toVersion: number;
  description: string;
}

export interface ContractMigrationEntry {
  path: string;
  contractId: string | null;
  format: string | null;
  fromVersion: number | null;
  toVersion: number | null;
  status: ContractMigrationEntryStatus;
  steps: ContractMigrationStep[];
  error: string | null;
}

export interface ContractMigrationsSummary {
  scanned: number;
  current: number;
  migratable: number;
  migrated: number;
  unsupported: number;
  invalid: number;
  skipped: number;
}

export interface ContractMigrationsReport {
  schemaVersion: typeof CONTRACT_MIGRATIONS_SCHEMA_VERSION;
  format: typeof CONTRACT_MIGRATIONS_FORMAT;
  source: { engine: typeof CONTRACT_MIGRATIONS_SOURCE_ENGINE; version: string };
  registryVersion: number;
  registryFingerprint: string;
  mode: { write: boolean };
  entries: ContractMigrationEntry[];
  summary: ContractMigrationsSummary;
  warnings: string[];
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const nonNegativeInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pathSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed")
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) &&
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    "expected safe workspace-relative POSIX path",
  );
const nullableVersion = nonNegativeInt.nullable();
const singleLineTextSchema = z
  .string()
  .min(1)
  .max(CONTRACT_MIGRATIONS_MAX_STRING)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed");
const nullableText = singleLineTextSchema.nullable();
const identifierTextSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed");
const stepSchema = z
  .object({
    fromVersion: nonNegativeInt,
    toVersion: nonNegativeInt,
    description: z.string().min(1).max(CONTRACT_MIGRATIONS_MAX_STRING),
  })
  .strict();

const entrySchema = z
  .object({
    path: pathSchema,
    contractId: identifierTextSchema.nullable(),
    format: identifierTextSchema.nullable(),
    fromVersion: nullableVersion,
    toVersion: nullableVersion,
    status: z.enum(CONTRACT_MIGRATION_ENTRY_STATUSES),
    steps: z.array(stepSchema).max(CONTRACT_MIGRATIONS_MAX_STEPS),
    error: nullableText,
  })
  .strict();

const summarySchema = z
  .object({
    scanned: nonNegativeInt,
    current: nonNegativeInt,
    migratable: nonNegativeInt,
    migrated: nonNegativeInt,
    unsupported: nonNegativeInt,
    invalid: nonNegativeInt,
    skipped: nonNegativeInt,
  })
  .strict();

const reportSchema = z
  .object({
    schemaVersion: z.literal(CONTRACT_MIGRATIONS_SCHEMA_VERSION),
    format: z.literal(CONTRACT_MIGRATIONS_FORMAT),
    source: z
      .object({
        engine: z.literal(CONTRACT_MIGRATIONS_SOURCE_ENGINE),
        version: z.string().min(1).max(64),
      })
      .strict(),
    registryVersion: nonNegativeInt,
    registryFingerprint: z.string().regex(sha256Pattern, "expected lowercase sha256 hex"),
    mode: z.object({ write: z.boolean() }).strict(),
    entries: z.array(entrySchema).max(CONTRACT_MIGRATIONS_MAX_ENTRIES),
    summary: summarySchema,
    warnings: z
      .array(
        z
          .string()
          .min(1)
          .max(CONTRACT_MIGRATIONS_MAX_STRING)
          .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed"),
      )
      .max(CONTRACT_MIGRATIONS_MAX_WARNINGS),
  })
  .strict();

export function summarizeContractMigrationEntries(
  entries: readonly ContractMigrationEntry[],
): ContractMigrationsSummary {
  const summary: ContractMigrationsSummary = {
    scanned: entries.length,
    current: 0,
    migratable: 0,
    migrated: 0,
    unsupported: 0,
    invalid: 0,
    skipped: 0,
  };
  for (const entry of entries) {
    if (entry.status === "current") summary.current += 1;
    else if (entry.status === "migrated") {
      summary.migrated += 1;
      summary.migratable += 1;
    } else if (entry.status === "would-migrate") summary.migratable += 1;
    else summary[entry.status] += 1;
  }
  return summary;
}

export function validateContractMigrationsReport(input: unknown): ContractMigrationsReport {
  const parsed = reportSchema.safeParse(input);
  if (!parsed.success) {
    throw new ContractMigrationsValidationError(
      parsed.error.issues.slice(0, 25).map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`.slice(0, 500);
      }),
    );
  }
  const report = parsed.data;
  const issues: string[] = [];
  if (report.registryVersion !== CONTRACT_REGISTRY_VERSION) {
    issues.push(`registryVersion: expected ${CONTRACT_REGISTRY_VERSION}`);
  }
  if (report.registryFingerprint !== contractRegistryFingerprint()) {
    issues.push("registryFingerprint: does not match current contract registry");
  }
  let previousPath: string | null = null;
  report.entries.forEach((entry, index) => {
    const label = `entries[${index}]`;
    if (previousPath !== null && entry.path <= previousPath) {
      issues.push(`${label}.path: entries must be strictly sorted by path without duplicates`);
    }
    previousPath = entry.path;
    const descriptor = entry.contractId !== null ? getContractDescriptor(entry.contractId) : undefined;
    if (entry.contractId !== null && descriptor === undefined) {
      issues.push(`${label}.contractId: unknown contract '${entry.contractId}'`);
    }
    if (entry.status === "current" || entry.status === "migrated" || entry.status === "would-migrate") {
      if (descriptor !== undefined) {
        if (entry.format !== descriptor.format) {
          issues.push(`${label}.format: expected ${descriptor.format === null ? "null" : descriptor.format}`);
        }
        if (entry.toVersion !== descriptor.currentVersion) {
          issues.push(`${label}.toVersion: expected current version ${descriptor.currentVersion}`);
        }
      }
    }
    if (entry.status === "current") {
      if (entry.contractId === null) issues.push(`${label}.contractId: current entry requires contractId`);
      if (entry.error !== null) issues.push(`${label}.error: current entry must not have error`);
      if (entry.steps.length !== 0) issues.push(`${label}.steps: current entry must not have migration steps`);
      if (entry.fromVersion === null) {
        if (entry.toVersion !== null) issues.push(`${label}.toVersion: must be null when fromVersion is null`);
      } else if (entry.toVersion !== entry.fromVersion) {
        issues.push(`${label}.toVersion: current entry must keep version`);
      }
    } else if (entry.status === "migrated" || entry.status === "would-migrate") {
      if (entry.status === "migrated" && !report.mode.write) {
        issues.push(`${label}.status: 'migrated' requires mode.write=true`);
      }
      if (entry.status === "would-migrate" && report.mode.write) {
        issues.push(`${label}.status: 'would-migrate' is not allowed when mode.write=true`);
      }
      if (entry.error !== null) issues.push(`${label}.error: migrated entry must not have error`);
      if (entry.steps.length === 0) issues.push(`${label}.steps: migrated entry requires steps`);
      if (entry.contractId === null) issues.push(`${label}.contractId: migrated entry requires contractId`);
      if (entry.fromVersion === null || entry.toVersion === null) {
        issues.push(`${label}: migrated entry requires fromVersion/toVersion`);
      } else {
        if (entry.steps[0]!.fromVersion !== entry.fromVersion) {
          issues.push(`${label}.steps[0].fromVersion: must equal fromVersion`);
        }
        for (let stepIndex = 0; stepIndex < entry.steps.length; stepIndex++) {
          const step = entry.steps[stepIndex]!;
          if (step.toVersion <= step.fromVersion) {
            issues.push(`${label}.steps[${stepIndex}]: toVersion must be greater than fromVersion`);
          }
          if (stepIndex > 0 && entry.steps[stepIndex - 1]!.toVersion !== step.fromVersion) {
            issues.push(`${label}.steps[${stepIndex}]: migration steps are not contiguous`);
          }
        }
        if (entry.steps[entry.steps.length - 1]!.toVersion !== entry.toVersion) {
          issues.push(`${label}.toVersion: must equal last step toVersion`);
        }
      }
    } else {
      if (entry.steps.length !== 0) issues.push(`${label}.steps: non-migrated entry must not have steps`);
      if (entry.status === "unsupported" || entry.status === "invalid") {
        if (entry.error === null) issues.push(`${label}.error: ${entry.status} entry requires error`);
      }
      if (entry.status === "skipped" && entry.error === null) {
        issues.push(`${label}.error: skipped entry requires reason`);
      }
    }
  });
  const expectedSummary = summarizeContractMigrationEntries(report.entries);
  for (const key of Object.keys(expectedSummary) as Array<keyof ContractMigrationsSummary>) {
    if (report.summary[key] !== expectedSummary[key]) {
      issues.push(`summary.${key}: does not match entries`);
    }
  }
  if (issues.length > 0) throw new ContractMigrationsValidationError(issues);
  return report;
}

export function stringifyContractMigrationsReport(report: ContractMigrationsReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
