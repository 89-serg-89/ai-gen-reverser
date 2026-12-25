// Этап 12.1: браузерно-безопасный снимок состояния VDP Genesis (vdp-state v1).
// Несёт VRAM/CRAM/VSRAM/регистры, H/V-счётчики, статус, DMA-статистику и флаги —
// достаточные для детерминированного рендера кадра в Runtime (Canvas 2D) и
// сохранения/восстановления состояния без ROM и Node-зависимостей.

import { z } from "zod";
import { paletteCycleSchema } from "./remake-pack.js";

export const VDP_STATE_SCHEMA_VERSION = 1 as const;
export const VDP_STATE_FORMAT = "vdp-state" as const;

export const VDP_STATE_VRAM_BYTES = 0x10000;
export const VDP_STATE_CRAM_COLORS = 64;
export const VDP_STATE_CRAM_BYTES = VDP_STATE_CRAM_COLORS * 2;
export const VDP_STATE_VSRAM_WORDS = 40;
export const VDP_STATE_VSRAM_BYTES = VDP_STATE_VSRAM_WORDS * 2;
export const VDP_STATE_REGISTER_COUNT = 0x18;

const base64Schema = z
  .string()
  .min(1)
  .max(4_000_000)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64 data");

const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const uint8 = z.number().int().min(0).max(255);
const uint16 = z.number().int().min(0).max(0xffff);

const vdpDmaSchema = z
  .object({
    transfers: nonNegativeInt,
    fillOps: nonNegativeInt,
    copyOps: nonNegativeInt,
    wordsTransferred: nonNegativeInt,
  })
  .strict();

const vdpInterruptsSchema = z
  .object({
    vblankCount: nonNegativeInt,
    hblankCount: nonNegativeInt,
  })
  .strict();

const vdpFlagsSchema = z
  .object({
    vblankActive: z.boolean(),
    vblankPending: z.boolean(),
    hblankPending: z.boolean(),
    dmaFillPending: z.boolean(),
    spriteOverflow: z.boolean(),
    spriteCollision: z.boolean(),
    displayEnabled: z.boolean(),
    shadowHighlight: z.boolean(),
  })
  .strict();

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

function base64ByteLength(text: string): number {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

export const vdpStateSnapshotSchema = z
  .object({
    schemaVersion: z.literal(VDP_STATE_SCHEMA_VERSION),
    format: z.literal(VDP_STATE_FORMAT),
    region: z.enum(["ntsc", "pal"]),
    frame: nonNegativeInt,
    line: nonNegativeInt,
    cycles: nonNegativeInt,
    cyclesIntoLine: nonNegativeInt,
    cyclesPerLine: positiveInt,
    cyclesPerFrame: positiveInt,
    linesPerFrame: positiveInt,
    hCounter: nonNegativeInt,
    vCounter: nonNegativeInt,
    hIntCounter: nonNegativeInt,
    oddFrame: z.boolean(),
    status: uint16,
    registers: z.array(uint8).length(VDP_STATE_REGISTER_COUNT),
    vramBase64: base64Schema,
    cramBase64: base64Schema,
    vsramBase64: base64Schema,
    dma: vdpDmaSchema,
    interrupts: vdpInterruptsSchema,
    flags: vdpFlagsSchema,
    activeWidth: z.union([z.literal(256), z.literal(320)]),
    activeHeight: z.union([z.literal(224), z.literal(240)]),
    h40: z.boolean(),
    v30: z.boolean(),
    paletteCycles: z.array(paletteCycleSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const addIssue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };

    const expectedLinesPerFrame = value.region === "pal" ? 313 : 262;
    if (value.linesPerFrame !== expectedLinesPerFrame) {
      addIssue(["linesPerFrame"], `linesPerFrame must be ${expectedLinesPerFrame} for ${value.region}`);
    }
    if (value.frame > 0x7fffffff) addIssue(["frame"], "frame is too large");
    if (value.cyclesPerLine > value.cyclesPerFrame) {
      addIssue(["cyclesPerLine"], "cyclesPerLine must not exceed cyclesPerFrame");
    } else {
      const expectedCyclesPerLine = Math.max(1, Math.ceil(value.cyclesPerFrame / value.linesPerFrame));
      if (value.cyclesPerLine !== expectedCyclesPerLine) {
        addIssue(["cyclesPerLine"], `cyclesPerLine must be ${expectedCyclesPerLine} for cyclesPerFrame/linesPerFrame`);
      }
    }
    if (value.cyclesIntoLine > value.cyclesPerLine) {
      addIssue(["cyclesIntoLine"], "cyclesIntoLine must not exceed cyclesPerLine");
    }
    if (value.line >= value.linesPerFrame) {
      addIssue(["line"], `line must be in 0..${value.linesPerFrame - 1}`);
    }

    const registerMode2 = value.registers[1] & 0xff;
    const registerMode4 = value.registers[12] & 0xff;

    const h40 = (registerMode4 & 0x01) !== 0;
    const v30 = (registerMode2 & 0x08) !== 0;
    if (value.h40 !== h40) addIssue(["h40"], "h40 must match register 12 bit 0");
    if (value.v30 !== v30) addIssue(["v30"], "v30 must match register 1 bit 3");
    const expectedWidth = h40 ? 320 : 256;
    const expectedHeight = v30 ? 240 : 224;
    if (value.activeWidth !== expectedWidth) {
      addIssue(["activeWidth"], `activeWidth must be ${expectedWidth} for this mode`);
    }
    if (value.activeHeight !== expectedHeight) {
      addIssue(["activeHeight"], `activeHeight must be ${expectedHeight} for this mode`);
    }
    if (value.flags.displayEnabled !== ((registerMode2 & 0x40) !== 0)) {
      addIssue(["flags", "displayEnabled"], "flags.displayEnabled must match register 1 bit 6");
    }
    if (value.flags.shadowHighlight !== ((registerMode4 & 0x08) !== 0)) {
      addIssue(["flags", "shadowHighlight"], "flags.shadowHighlight must match register 12 bit 3");
    }

    // Согласованность производных H/V-счётчиков и положения внутри строки.
    const totalLines = value.frame * value.linesPerFrame + value.line;
    // Этап 12.6: региональная сетка GPGX (3420 MCLK/строка) использует ceil-границы.
    const exactRegionFrame = value.region === "pal" ? 152923 : 128006;
    const lineStart =
      value.cyclesPerFrame === exactRegionFrame
        ? Math.ceil((totalLines * 3420) / 7)
        : Math.floor((totalLines * value.cyclesPerFrame) / value.linesPerFrame);
    if (value.cycles < lineStart) {
      addIssue(["cycles"], "cycles is before the start of the current line");
    } else if (value.cyclesIntoLine !== value.cycles - lineStart) {
      addIssue(["cyclesIntoLine"], "cyclesIntoLine must equal cycles - start of the current line");
    }
    const expectedH = Math.min(0xff, Math.floor((value.cyclesIntoLine * 0x100) / value.cyclesPerLine)) & 0xff;
    if (value.hCounter !== expectedH) {
      addIssue(["hCounter"], `hCounter must be ${expectedH} for this cyclesIntoLine`);
    }
    const vcMax = value.v30
      ? value.region === "pal"
        ? 0x10a
        : 0x106
      : value.region === "pal"
        ? 0x102
        : 0xea;
    let counterV = value.line;
    if (counterV > vcMax) counterV -= value.linesPerFrame;
    if (value.vCounter !== (counterV & 0xff)) {
      addIssue(["vCounter"], `vCounter must be ${counterV & 0xff} for line ${value.line}`);
    }

    if (base64ByteLength(value.vramBase64) !== VDP_STATE_VRAM_BYTES) {
      addIssue(["vramBase64"], `vramBase64 must decode to ${VDP_STATE_VRAM_BYTES} bytes`);
    }
    if (base64ByteLength(value.cramBase64) !== VDP_STATE_CRAM_BYTES) {
      addIssue(["cramBase64"], `cramBase64 must decode to ${VDP_STATE_CRAM_BYTES} bytes`);
    }
    if (base64ByteLength(value.vsramBase64) !== VDP_STATE_VSRAM_BYTES) {
      addIssue(["vsramBase64"], `vsramBase64 must decode to ${VDP_STATE_VSRAM_BYTES} bytes`);
    }
    if (value.vramBase64.length !== Math.ceil(VDP_STATE_VRAM_BYTES / 3) * 4) {
      addIssue(["vramBase64"], "vramBase64 has invalid encoded length");
    }
    if (value.cramBase64.length !== Math.ceil(VDP_STATE_CRAM_BYTES / 3) * 4) {
      addIssue(["cramBase64"], "cramBase64 has invalid encoded length");
    }
    if (value.vsramBase64.length !== Math.ceil(VDP_STATE_VSRAM_BYTES / 3) * 4) {
      addIssue(["vsramBase64"], "vsramBase64 has invalid encoded length");
    }

    for (const [index, cycle] of value.paletteCycles.entries()) {
      if (cycle.start > cycle.end) {
        addIssue(["paletteCycles", index, "start"], `start ${cycle.start} must be <= end ${cycle.end}`);
      }
    }
    // hIntCounter и registerMode1 не связаны жёстко: reg10 меняется независимо от счётчика.
  });

export type VdpStateSnapshot = z.infer<typeof vdpStateSnapshotSchema>;

export class VdpStateValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid vdp-state snapshot: ${issues.join("; ")}`);
    this.name = "VdpStateValidationError";
    this.issues = issues;
  }
}

export function validateVdpStateSnapshot(input: unknown): VdpStateSnapshot {
  const parsed = vdpStateSnapshotSchema.safeParse(input);
  if (!parsed.success) throw new VdpStateValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function parseVdpStateSnapshot(input: unknown): VdpStateSnapshot {
  return validateVdpStateSnapshot(input);
}

export function parseVdpStateSnapshotJson(json: string): VdpStateSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new VdpStateValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateVdpStateSnapshot(raw);
}

export function stringifyVdpStateSnapshot(snapshot: VdpStateSnapshot): string {
  return `${JSON.stringify(validateVdpStateSnapshot(snapshot), null, 2)}\n`;
}
