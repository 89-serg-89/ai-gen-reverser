// Этап 13.3: контракт функции для слоя `overrides`.
// Модуль браузерно-безопасен (zod + чистый TS): описывает входы/выходы,
// регистры и память функции, проверяет совместимость замены и трасс.
// Используется Project/Base Pack/Remake Pack, сборщиком и Runtime.

import { z } from "zod";

export const hexAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x000200");

export const registerNameSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z_][A-Za-z0-9.]*$/, "expected register name like d0, a1 or sr");

export const overrideMemoryAccessSchema = z.enum(["read", "write", "read-write"]);

/** Диапазон памяти, который функция читает/пишет по контракту. */
export const functionMemoryRangeSchema = z.object({
  address: hexAddressSchema,
  size: z.number().int().positive().max(65536).default(1),
  access: overrideMemoryAccessSchema.default("read-write"),
  role: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(128).optional(),
});
export type FunctionMemoryRange = z.output<typeof functionMemoryRangeSchema>;

export const functionRegistersSchema = z.object({
  /** Регистры, значения которых функция читает на входе. */
  inputs: z.array(registerNameSchema).default([]),
  /** Регистры, которые функция изменяет/выдаёт на выходе. */
  outputs: z.array(registerNameSchema).default([]),
  /** Регистры, которые функция обязана сохранить (не менять). */
  preserved: z.array(registerNameSchema).default([]),
});
export type FunctionRegisters = z.output<typeof functionRegistersSchema>;

export const functionMemoryContractSchema = z.object({
  reads: z.array(functionMemoryRangeSchema).default([]),
  writes: z.array(functionMemoryRangeSchema).default([]),
});
export type FunctionMemoryContract = z.output<typeof functionMemoryContractSchema>;

/**
 * Контракт функции: входы/выходы (имена параметров/значений), регистры и память.
 * Поля inputs/outputs/preservesMemory сохранены с этапа 8.3 для обратной совместимости.
 */
export const functionContractSchema = z.object({
  inputs: z.array(z.string().min(1).max(128)).default([]),
  outputs: z.array(z.string().min(1).max(128)).default([]),
  registers: functionRegistersSchema.default({ inputs: [], outputs: [], preserved: [] }),
  memory: functionMemoryContractSchema.default({ reads: [], writes: [] }),
  /** true — функция не имеет права писать в память; false — запись допустима. */
  preservesMemory: z.boolean().optional(),
  signature: z.string().min(1).max(256).optional(),
  description: z.string().min(1).max(512).optional(),
});
export type FunctionContract = z.output<typeof functionContractSchema>;

const jsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** Наблюдение вызова функции из трассы: используется для проверки override. */
export const overrideTraceSampleSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  inputs: z.record(z.string().min(1), jsonScalarSchema).optional(),
  outputs: z.record(z.string().min(1), jsonScalarSchema).optional(),
  registers: z
    .object({
      inputs: z.record(registerNameSchema, z.number().int()).optional(),
      outputs: z.record(registerNameSchema, z.number().int()).optional(),
      preserved: z
        .record(registerNameSchema, z.object({ before: z.number().int(), after: z.number().int() }))
        .optional(),
    })
    .optional(),
  memory: z
    .object({
      reads: z.array(hexAddressSchema).default([]),
      writes: z.array(hexAddressSchema).default([]),
    })
    .optional(),
});
export type OverrideTraceSample = z.output<typeof overrideTraceSampleSchema>;

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function normalizeFunctionContract(input: unknown): FunctionContract {
  return functionContractSchema.parse(input ?? {});
}

export function parseOverrideTraceSamples(input: unknown): OverrideTraceSample[] {
  return z.array(overrideTraceSampleSchema).parse(input ?? []);
}

/** Приводит адрес к числу; возвращает null для невалидной строки. */
export function parseContractAddress(value: string): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,8}$/.test(value)) return null;
  const parsed = Number.parseInt(value.slice(2), 16);
  return Number.isFinite(parsed) ? parsed : null;
}

function lowercaseRegisters(registers: readonly string[]): string[] {
  return [...new Set(registers.map((register) => register.toLowerCase()))];
}

function rangeStart(range: Pick<FunctionMemoryRange, "address">): number | null {
  return parseContractAddress(range.address);
}

function rangeEnd(range: Pick<FunctionMemoryRange, "address" | "size">): number | null {
  const start = rangeStart(range);
  return start === null ? null : start + range.size - 1;
}

function rangeCovers(outer: FunctionMemoryRange, inner: FunctionMemoryRange, access: "read" | "write"): boolean {
  const outerStart = rangeStart(outer);
  const innerStart = rangeStart(inner);
  if (outerStart === null || innerStart === null) return false;
  const outerEnd = outerStart + outer.size - 1;
  const innerEnd = innerStart + inner.size - 1;
  if (innerStart < outerStart || innerEnd > outerEnd) return false;
  return outer.access === "read-write" || outer.access === access;
}

function rangesContainAddress(
  ranges: readonly FunctionMemoryRange[],
  address: number,
  access: "read" | "write",
): boolean {
  return ranges.some((range) => {
    const start = rangeStart(range);
    if (start === null) return false;
    const end = start + range.size - 1;
    if (address < start || address > end) return false;
    return range.access === "read-write" || range.access === access;
  });
}

function splitParameters(raw: string): string[] {
  const params: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of raw) {
    if (char === "(" || char === "[" || char === "{" || char === "<") depth++;
    if (char === ")" || char === "]" || char === "}" || char === ">") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) {
      params.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) params.push(current);
  return params
    .map((param) => param.trim())
    .filter((param) => param.length > 0);
}

function parameterNames(raw: string): string[] {
  return splitParameters(raw).map((param, index) => {
    const withoutDefault = param.replace(/\s*=.*$/s, "").trim();
    const withoutRest = withoutDefault.replace(/^\.\.\./, "").trim();
    const identifier = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(withoutRest);
    return identifier ? identifier[1] : `arg${index}`;
  });
}

/** Возвращает список параметров экспортированной функции из TS-исходника (или undefined). */
export function findExportedFunctionParams(source: string, functionName: string): string[] | undefined {
  const escaped = functionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const functionPattern = new RegExp(
    `export\\s+(?:async\\s+)?function\\s+${escaped}\\s*\\(([^)]*)\\)`,
  );
  const functionMatch = functionPattern.exec(source);
  if (functionMatch) return parameterNames(functionMatch[1]);
  const constPattern = new RegExp(
    `export\\s+const\\s+${escaped}\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\(([^)]*)\\)`,
  );
  const constMatch = constPattern.exec(source);
  if (constMatch) return parameterNames(constMatch[1]);
  const singleParamArrow = new RegExp(
    `export\\s+const\\s+${escaped}\\s*=\\s*(?:async\\s*)?([A-Za-z_$][A-Za-z0-9_$]*)\\s*=>`,
  );
  const arrowMatch = singleParamArrow.exec(source);
  if (arrowMatch) return [arrowMatch[1]];
  return undefined;
}

const SIGNATURE_SOURCE_PATTERN = /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*\(([^)]*)\)/;

/**
 * Выводит базовый контракт функции из TS-исходника: имена параметров → inputs,
 * сигнатура (если похожа на объявление функции) сохраняется в signature.
 */
export function inferFunctionContractFromSource(
  source: string,
  functionName: string,
  signature?: string,
): FunctionContract | undefined {
  const params = findExportedFunctionParams(source, functionName);
  if (params === undefined) return undefined;
  return normalizeFunctionContract({
    inputs: params,
    ...(signature !== undefined ? { signature } : {}),
  });
}

/** Разбирает строку-сигнатуру вида `readInput(mem, state)` в контракт (inputs). */
export function parseSignatureContract(signature: string): FunctionContract | undefined {
  const match = SIGNATURE_SOURCE_PATTERN.exec(signature);
  if (!match) return undefined;
  return normalizeFunctionContract({ inputs: parameterNames(match[1]), signature });
}

export interface FunctionContractCompatibilityOptions {
  functionName?: string;
  /** Исходник реализации override (для проверки экспорта/арности). */
  source?: string;
  /** Сигнатура из слоя Project (override.signature). */
  signature?: string;
}

export interface FunctionContractCompatibilityResult {
  ok: boolean;
  issues: string[];
  warnings: string[];
  base: FunctionContract;
  override: FunctionContract;
}

function missingItems(required: readonly string[], actual: readonly string[]): string[] {
  const actualSet = new Set(actual);
  return required.filter((item) => !actualSet.has(item));
}

function extraItems(actual: readonly string[], required: readonly string[]): string[] {
  const requiredSet = new Set(required);
  return actual.filter((item) => !requiredSet.has(item));
}

/**
 * Проверяет совместимость контракта override с контрактом базовой функции:
 * входы/выходы, регистры (inputs/outputs/preserved), память (reads/writes/preservesMemory),
 * сигнатуру и экспорт функции в исходнике.
 */
export function checkFunctionContractCompatibility(
  baseInput: unknown,
  overrideInput: unknown,
  options: FunctionContractCompatibilityOptions = {},
): FunctionContractCompatibilityResult {
  const base = normalizeFunctionContract(baseInput);
  const override = normalizeFunctionContract(overrideInput);
  const issues: string[] = [];
  const warnings: string[] = [];

  for (const input of missingItems(base.inputs, override.inputs)) {
    issues.push(`missing base input '${input}'`);
  }
  for (const output of missingItems(base.outputs, override.outputs)) {
    issues.push(`missing base output '${output}'`);
  }
  for (const input of extraItems(override.inputs, base.inputs)) {
    warnings.push(`override declares extra input '${input}'`);
  }
  for (const output of extraItems(override.outputs, base.outputs)) {
    warnings.push(`override declares extra output '${output}'`);
  }

  const baseReg = {
    inputs: lowercaseRegisters(base.registers.inputs),
    outputs: lowercaseRegisters(base.registers.outputs),
    preserved: lowercaseRegisters(base.registers.preserved),
  };
  const overrideReg = {
    inputs: lowercaseRegisters(override.registers.inputs),
    outputs: lowercaseRegisters(override.registers.outputs),
    preserved: lowercaseRegisters(override.registers.preserved),
  };
  for (const register of missingItems(baseReg.inputs, overrideReg.inputs)) {
    issues.push(`missing base register input '${register}'`);
  }
  for (const register of missingItems(baseReg.outputs, overrideReg.outputs)) {
    issues.push(`missing base register output '${register}'`);
  }
  for (const register of missingItems(baseReg.preserved, overrideReg.preserved)) {
    issues.push(`override does not preserve base register '${register}'`);
  }

  const baseHasMemory =
    base.memory.reads.length > 0 || base.memory.writes.length > 0 || base.preservesMemory !== undefined;
  if (baseHasMemory) {
    if (base.preservesMemory === true) {
      if (override.preservesMemory === false) {
        issues.push("base contract requires preserving memory, but override sets preservesMemory=false");
      }
      if (override.memory.writes.length > 0) {
        issues.push("base contract preserves memory, but override declares memory writes");
      }
    }
    for (const baseWrite of base.memory.writes) {
      const covered = override.memory.writes.some((range) => rangeCovers(range, baseWrite, "write"));
      if (!covered) {
        issues.push(`override does not declare required memory write at ${baseWrite.address}`);
      }
    }
    for (const overrideWrite of override.memory.writes) {
      const allowed = base.memory.writes.some((range) => rangeCovers(range, overrideWrite, "write"));
      if (!allowed && !(base.preservesMemory === true && override.memory.writes.length > 0)) {
        issues.push(`override writes undeclared memory at ${overrideWrite.address}`);
      }
    }
    for (const baseRead of base.memory.reads) {
      const covered =
        override.memory.reads.some((range) => rangeCovers(range, baseRead, "read")) ||
        override.memory.writes.some((range) => rangeCovers(range, baseRead, "read"));
      if (!covered) {
        issues.push(`override does not declare required memory read at ${baseRead.address}`);
      }
    }
    for (const overrideRead of override.memory.reads) {
      const allowed =
        base.memory.reads.some((range) => rangeCovers(range, overrideRead, "read")) ||
        base.memory.writes.some((range) => rangeCovers(range, overrideRead, "read"));
      if (!allowed) {
        warnings.push(`override declares extra memory read at ${overrideRead.address}`);
      }
    }
  }

  if (base.signature !== undefined && override.signature !== undefined && base.signature !== override.signature) {
    issues.push(
      `override signature '${override.signature}' differs from base signature '${base.signature}'`,
    );
  }
  if (
    options.signature !== undefined &&
    base.signature !== undefined &&
    options.signature !== base.signature
  ) {
    issues.push(`override signature '${options.signature}' differs from base signature '${base.signature}'`);
  }

  if (options.source !== undefined) {
    const name = options.functionName;
    if (name !== undefined) {
      const params = findExportedFunctionParams(options.source, name);
      if (params === undefined) {
        issues.push(`override code does not export function '${name}'`);
      } else if (override.inputs.length > 0 && params.length !== override.inputs.length) {
        issues.push(
          `override function '${name}' accepts ${params.length} parameter(s), contract declares ${override.inputs.length} input(s)`,
        );
      }
    }
  }

  return { ok: issues.length === 0, issues, warnings, base, override };
}

export interface OverrideTraceCoverage {
  samples: number;
  inputs: string[];
  outputs: string[];
  registers: string[];
  memoryAddresses: string[];
}

export interface OverrideTraceVerification {
  ok: boolean;
  issues: string[];
  warnings: string[];
  coverage: OverrideTraceCoverage;
}

/**
 * Проверяет наблюдения трассы против контракта: выходы/регистры/память не должны
 * выходить за объявленный контракт, preserved-регистры не должны меняться.
 */
export function verifyOverrideTraces(
  contractInput: unknown,
  samplesInput: unknown,
): OverrideTraceVerification {
  const contract = normalizeFunctionContract(contractInput);
  const samples = parseOverrideTraceSamples(samplesInput);
  const issues: string[] = [];
  const warnings: string[] = [];

  const declaredInputs = new Set(contract.inputs);
  const declaredOutputs = new Set(contract.outputs);
  const declaredRegInputs = new Set(lowercaseRegisters(contract.registers.inputs));
  const declaredRegOutputs = new Set(lowercaseRegisters(contract.registers.outputs));
  const declaredPreserved = new Set(lowercaseRegisters(contract.registers.preserved));
  const coverageInputs = new Set<string>();
  const coverageOutputs = new Set<string>();
  const coverageRegisters = new Set<string>();
  const coverageMemory = new Set<string>();

  const hasMemoryContract =
    contract.memory.reads.length > 0 ||
    contract.memory.writes.length > 0 ||
    contract.preservesMemory === true;

  samples.forEach((sample, index) => {
    const label = sample.id !== undefined ? `sample '${sample.id}'` : `sample[${index}]`;
    if (sample.inputs !== undefined) {
      for (const key of Object.keys(sample.inputs)) {
        coverageInputs.add(key);
        if (contract.inputs.length > 0 && !declaredInputs.has(key)) {
          issues.push(`${label}: undeclared input '${key}'`);
        }
      }
    }
    if (sample.outputs !== undefined) {
      for (const key of Object.keys(sample.outputs)) {
        coverageOutputs.add(key);
        if (!declaredOutputs.has(key)) {
          issues.push(`${label}: undeclared output '${key}'`);
        }
      }
    }
    if (sample.registers?.inputs !== undefined) {
      for (const register of Object.keys(sample.registers.inputs)) {
        const normalized = register.toLowerCase();
        coverageRegisters.add(normalized);
        if (!declaredRegInputs.has(normalized)) {
          issues.push(`${label}: undeclared input register '${register}'`);
        }
      }
    }
    if (sample.registers?.outputs !== undefined) {
      for (const register of Object.keys(sample.registers.outputs)) {
        const normalized = register.toLowerCase();
        coverageRegisters.add(normalized);
        if (!declaredRegOutputs.has(normalized) && !declaredPreserved.has(normalized)) {
          issues.push(`${label}: undeclared output register '${register}'`);
        }
      }
    }
    if (sample.registers?.preserved !== undefined) {
      for (const [register, values] of Object.entries(sample.registers.preserved)) {
        const normalized = register.toLowerCase();
        coverageRegisters.add(normalized);
        if (!declaredPreserved.has(normalized)) {
          warnings.push(`${label}: preserved register '${register}' is not declared in contract`);
          continue;
        }
        if (values.before !== values.after) {
          issues.push(
            `${label}: preserved register '${register}' changed from ${values.before} to ${values.after}`,
          );
        }
      }
    }
    if (sample.registers?.inputs !== undefined && sample.registers?.outputs !== undefined) {
      for (const register of declaredPreserved) {
        const before = Object.entries(sample.registers.inputs).find(
          ([name]) => name.toLowerCase() === register,
        )?.[1];
        const after = Object.entries(sample.registers.outputs).find(
          ([name]) => name.toLowerCase() === register,
        )?.[1];
        if (before !== undefined && after !== undefined && before !== after) {
          issues.push(`${label}: preserved register '${register}' changed from ${before} to ${after}`);
        }
      }
    }
    if (sample.memory !== undefined) {
      for (const address of sample.memory.reads) {
        const normalized = address.toLowerCase();
        coverageMemory.add(normalized);
        const numeric = parseContractAddress(address);
        const allowed =
          numeric !== null &&
          (rangesContainAddress(contract.memory.reads, numeric, "read") ||
            rangesContainAddress(contract.memory.writes, numeric, "read"));
        if (!allowed) {
          issues.push(
            hasMemoryContract
              ? `${label}: memory read at ${address} is outside the contract`
              : `${label}: undeclared memory read at ${address}`,
          );
        }
      }
      for (const address of sample.memory.writes) {
        const normalized = address.toLowerCase();
        coverageMemory.add(normalized);
        const numeric = parseContractAddress(address);
        if (contract.preservesMemory === true) {
          issues.push(`${label}: memory write at ${address} violates preservesMemory=true`);
          continue;
        }
        const allowed =
          numeric !== null && rangesContainAddress(contract.memory.writes, numeric, "write");
        if (!allowed) {
          issues.push(
            hasMemoryContract
              ? `${label}: memory write at ${address} is outside the contract`
              : `${label}: undeclared memory write at ${address}`,
          );
        }
      }
    }
  });

  if (samples.length === 0) {
    warnings.push("no trace samples provided; trace compatibility is not verified");
  } else {
    for (const input of contract.inputs) {
      if (!coverageInputs.has(input)) warnings.push(`trace samples do not cover input '${input}'`);
    }
    for (const output of contract.outputs) {
      if (!coverageOutputs.has(output)) warnings.push(`trace samples do not cover output '${output}'`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    warnings,
    coverage: {
      samples: samples.length,
      inputs: [...coverageInputs].sort(),
      outputs: [...coverageOutputs].sort(),
      registers: [...coverageRegisters].sort(),
      memoryAddresses: [...coverageMemory].sort(),
    },
  };
}

export interface FunctionTargetLike {
  id?: string;
  key?: string;
  name?: string;
  address?: string;
}

/**
 * Сопоставляет цель override (стабильный ID, имя, ключ или адрес) с функцией.
 * Поддерживает `function:<name>`, `function:0x000200`, голые имя/адрес и сравнение
 * адресов с ведущими нулями/без учёта регистра.
 */
export function matchFunctionTarget(candidate: FunctionTargetLike, target: string | undefined): boolean {
  if (typeof target !== "string" || target.length === 0) return false;
  const raw = target.startsWith("function:") ? target.slice("function:".length) : target;
  if (candidate.id !== undefined && candidate.id === target) return true;
  if (candidate.key !== undefined && candidate.key === raw) return true;
  if (candidate.name !== undefined) {
    if (candidate.name === raw) return true;
    if (candidate.name.toLowerCase() === raw.toLowerCase()) return true;
  }
  if (candidate.address !== undefined) {
    const candidateAddress = parseContractAddress(candidate.address);
    const targetAddress = parseContractAddress(raw);
    if (candidateAddress !== null && targetAddress !== null && candidateAddress === targetAddress) {
      return true;
    }
  }
  return false;
}

/** Компактная сводка контракта для отчётов/отладки. */
export function summarizeFunctionContract(contract: FunctionContract): Record<string, unknown> {
  return {
    inputs: [...contract.inputs],
    outputs: [...contract.outputs],
    registers: {
      inputs: [...contract.registers.inputs],
      outputs: [...contract.registers.outputs],
      preserved: [...contract.registers.preserved],
    },
    memory: {
      reads: contract.memory.reads.map((range) => ({
        address: range.address,
        size: range.size,
        access: range.access,
      })),
      writes: contract.memory.writes.map((range) => ({
        address: range.address,
        size: range.size,
        access: range.access,
      })),
    },
    ...(contract.preservesMemory !== undefined ? { preservesMemory: contract.preservesMemory } : {}),
    ...(contract.signature !== undefined ? { signature: contract.signature } : {}),
  };
}

/** Валидация контракта функции с человекочитаемыми ошибками. */
export function validateFunctionContract(input: unknown): { ok: boolean; errors: string[] } {
  const parsed = functionContractSchema.safeParse(input ?? {});
  if (parsed.success) return { ok: true, errors: [] };
  return { ok: false, errors: formatZodIssues(parsed.error) };
}
