import type { ExtractedAsset, RomInfo } from "./types.js";
import type { CallGraph } from "./call-graph.js";

export type FullReverseStageStatus = "ok" | "partial" | "failed";

export interface FullReverseGraphicsSection {
  status: FullReverseStageStatus;
  error?: string;
  palettePath?: string;
  titleScreenPath?: string;
  viewport?: {
    widthTiles?: number;
    heightTiles?: number;
  };
  planeCount?: number;
  paletteSegmentCount?: number;
}

export interface FullReverseSoundDriver {
  driver: string;
  confidence: string;
  hint: string | null;
  hintConflict: boolean;
  mode: string;
  romAddress: string | null;
  /** Размер Z80-образа (после распаковки для сжатых драйверов). */
  size: number | null;
  /** Размер образа/потока в ROM (для несжатых совпадает с size). */
  romSize?: number | null;
  compression?: string | null;
  decompressedSize?: number | null;
  sizeSource?: string | null;
  entryOffset: number | null;
  stackPointer: number | null;
  savedPath?: string;
}

export interface FullReverseMusicTrack {
  key: string;
  title?: string;
  bankAddress: string;
  songId: number;
  durationTicks: number;
  midiPath: string;
  midiSize: number;
  trackCount: number;
  noteCount: number;
  tempoEventCount: number;
  durationSeconds: number;
}

export interface FullReverseSoundSection {
  status: FullReverseStageStatus;
  driver?: FullReverseSoundDriver;
  driverError?: string;
  musicSource?: "config" | "llm";
  tracks?: FullReverseMusicTrack[];
  musicError?: string;
}

export interface FullReverseLogicFunction {
  key: string;
  name: string;
  address: string;
  endAddress: string;
  instructionCount: number;
  filePath: string;
  warnings: string[];
  signatures: string[];
  description?: string;
}

export interface FullReverseLogicSection {
  status: FullReverseStageStatus;
  source?: "config" | "llm" | "signatures";
  error?: string;
  functions?: FullReverseLogicFunction[];
  /** Межфункциональный граф прямых вызовов (JSR/BSR/JMP) между функциями логики. */
  callGraph?: CallGraph;
}

export const FULL_REVERSE_MANIFEST_SCHEMA_VERSION = 1 as const;

/** Машиночитаемый манифест полного реверса: единый индекс извлечённых ассетов и секций. */
export interface FullReverseManifest {
  schemaVersion: typeof FULL_REVERSE_MANIFEST_SCHEMA_VERSION;
  game: string;
  romPath: string;
  ok: boolean;
  header: RomInfo;
  graphics: FullReverseGraphicsSection;
  sound: FullReverseSoundSection;
  logic: FullReverseLogicSection;
  assets: ExtractedAsset[];
  warnings: string[];
}

function hex(value: number, width: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  return `0x${safe.toString(16).toUpperCase().padStart(width, "0")}`;
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

/** Нормализует многострочный текст для списковых пунктов Markdown (описания/предупреждения). */
function normalizeListText(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ").replace(/\s+/g, " ").trim();
}

function summaryDetails(manifest: FullReverseManifest): { graphics: string; sound: string; logic: string } {
  const graphics = manifest.graphics;
  const graphicsDetails =
    graphics.status === "ok"
      ? `${graphics.planeCount ?? 0} plane(s), ${graphics.paletteSegmentCount ?? 0} palette segment(s)`
      : graphics.error ?? "see details";

  const sound = manifest.sound;
  let soundDetails: string;
  if (sound.status === "ok") {
    const driver = sound.driver ? sound.driver.driver : "driver";
    soundDetails = `${driver}, ${sound.tracks?.length ?? 0} track(s)`;
  } else {
    soundDetails = [sound.driverError, sound.musicError].filter(Boolean).join("; ") || "see details";
  }

  const logic = manifest.logic;
  const logicDetails =
    logic.status === "ok"
      ? `${logic.source ?? "unknown"} source, ${logic.functions?.length ?? 0} function(s)`
      : logic.status === "partial"
        ? [
            `${logic.source ?? "unknown"} source, ${logic.functions?.length ?? 0} function(s)`,
            logic.error,
          ]
            .filter(Boolean)
            .join("; ")
        : logic.error ?? "see details";

  return { graphics: graphicsDetails, sound: soundDetails, logic: logicDetails };
}

/** Детерминированный Markdown-отчёт полного реверса. Числа/адреса берутся только из манифеста. */
export function renderFullReportMarkdown(manifest: FullReverseManifest): string {
  const info = manifest.header;
  const title = info.name || info.domesticName || info.overseasName || manifest.game;
  const lines: string[] = [`# Full Reverse Report — ${title}`, ""];

  lines.push(`- **Game:** ${manifest.game}`);
  lines.push(`- **ROM path:** ${manifest.romPath}`);
  lines.push(`- **Pipeline status:** ${manifest.ok ? "ok" : "incomplete"}`);
  lines.push(`- **File size:** ${info.fileSize} bytes (${hex(info.fileSize, 8)})`);
  lines.push(`- **Entry point (reset PC):** ${hex(info.entryPoint, 8)}`);
  lines.push(`- **Initial stack pointer (SSP):** ${hex(info.initialStackPointer, 8)}`);
  lines.push(
    `- **Checksum:** ${hex(info.checksum, 4)} (calculated ${hex(info.calculatedChecksum, 4)}, valid: ${
      info.isValid ? "yes" : "no"
    })`,
  );
  lines.push("");

  const details = summaryDetails(manifest);
  lines.push("## Summary", "", "| Section | Status | Details |", "| --- | --- | --- |");
  lines.push(`| Graphics | ${manifest.graphics.status} | ${escapeCell(details.graphics)} |`);
  lines.push(`| Sound | ${manifest.sound.status} | ${escapeCell(details.sound)} |`);
  lines.push(`| Logic | ${manifest.logic.status} | ${escapeCell(details.logic)} |`);
  lines.push("");

  lines.push("## Graphics", "");
  lines.push(`- **Status:** ${manifest.graphics.status}`);
  if (manifest.graphics.error) lines.push(`- **Error:** ${manifest.graphics.error}`);
  if (manifest.graphics.titleScreenPath) {
    lines.push(`- **Title screen:** \`${manifest.graphics.titleScreenPath}\``);
  }
  if (manifest.graphics.palettePath) {
    lines.push(`- **Palette:** \`${manifest.graphics.palettePath}\``);
  }
  if (manifest.graphics.viewport) {
    const vp = manifest.graphics.viewport;
    const width = vp.widthTiles ?? "?";
    const height = vp.heightTiles ?? "?";
    lines.push(`- **Viewport:** ${width}x${height} tiles`);
  }
  if (manifest.graphics.planeCount !== undefined) {
    lines.push(`- **Planes:** ${manifest.graphics.planeCount}`);
  }
  if (manifest.graphics.paletteSegmentCount !== undefined) {
    lines.push(`- **Palette segments:** ${manifest.graphics.paletteSegmentCount}`);
  }
  if (!manifest.graphics.error && !manifest.graphics.titleScreenPath && !manifest.graphics.palettePath) {
    lines.push("_No graphics assets._");
  }
  lines.push("");

  const sound = manifest.sound;
  lines.push("## Sound", "");
  lines.push(`- **Status:** ${sound.status}`);
  if (sound.driverError) lines.push(`- **Driver error:** ${sound.driverError}`);
  if (sound.driver) {
    const conflictNote = sound.driver.hintConflict ? `, config hint '${sound.driver.hint}' conflicts with ROM` : "";
    lines.push(`- **Driver:** ${sound.driver.driver} (${sound.driver.confidence} confidence${conflictNote})`);
    if (sound.driver.romAddress) {
      const entry =
        sound.driver.entryOffset !== null
          ? `, entry ${hex(sound.driver.entryOffset, 4)}`
          : "";
      const sp =
        sound.driver.stackPointer !== null ? `, SP ${hex(sound.driver.stackPointer, 4)}` : "";
      const compression =
        sound.driver.compression && sound.driver.romSize != null
          ? `, ${sound.driver.compression}-compressed ${sound.driver.romSize} bytes in ROM`
          : "";
      lines.push(
        `- **Driver image:** ${sound.driver.romAddress} (${sound.driver.size ?? 0} bytes${compression}${entry}${sp})`,
      );
    }
    if (sound.driver.savedPath) lines.push(`- **Driver report:** \`${sound.driver.savedPath}\``);
  }
  if (sound.musicError) lines.push(`- **Music error:** ${sound.musicError}`);
  if (sound.musicSource) lines.push(`- **Music source:** ${sound.musicSource}`);
  if (sound.tracks && sound.tracks.length > 0) {
    lines.push(
      "",
      "### Music tracks",
      "",
      "| Track | Title | Song | Bank | Tracks | Notes | Duration | MIDI |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const track of sound.tracks) {
      lines.push(
        `| ${escapeCell(track.key)} | ${escapeCell(track.title ?? "—")} | ${track.songId} | ${escapeCell(
          track.bankAddress,
        )} | ${track.trackCount} | ${track.noteCount} | ${track.durationSeconds}s | \`${track.midiPath}\` |`,
      );
    }
  } else if (!sound.driverError && !sound.musicError) {
    lines.push("_No sound assets._");
  }
  lines.push("");

  const logic = manifest.logic;
  lines.push("## Logic", "");
  lines.push(`- **Status:** ${logic.status}`);
  if (logic.source) lines.push(`- **Source:** ${logic.source}`);
  if (logic.error) lines.push(`- **Error:** ${logic.error}`);
  if (logic.functions && logic.functions.length > 0) {
    lines.push(
      "",
      "| Function | Address | End | Instructions | Signatures | File |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const fn of logic.functions) {
      const signatures = fn.signatures.length > 0 ? fn.signatures.join(", ") : "—";
      lines.push(
        `| ${escapeCell(fn.name)} | ${escapeCell(fn.address)} | ${escapeCell(fn.endAddress)} | ${
          fn.instructionCount
        } | ${escapeCell(signatures)} | \`${fn.filePath}\` |`,
      );
    }
    const described = logic.functions.filter((fn) => fn.description);
    if (described.length > 0) {
      lines.push("", "### Descriptions", "");
      for (const fn of described) {
        lines.push(`- **${fn.name}:** ${normalizeListText(fn.description ?? "")}`);
      }
    }
    const withWarnings = logic.functions.filter((fn) => fn.warnings.length > 0);
    if (withWarnings.length > 0) {
      lines.push("", "### Logic warnings", "");
      for (const fn of withWarnings) {
        for (const warning of fn.warnings) {
          lines.push(`- **${fn.name}:** ${normalizeListText(warning)}`);
        }
      }
    }
  } else if (!logic.error) {
    lines.push("_No logic functions._");
  }
  if (logic.callGraph) {
    const graph = logic.callGraph;
    lines.push("", "### Call graph", "");
    if (graph.edges.length > 0) {
      lines.push(
        "| Caller | At | Target | Target address | Kind |",
        "| --- | --- | --- | --- | --- |",
      );
      for (const edge of graph.edges) {
        lines.push(
          `| ${escapeCell(edge.from)} | ${escapeCell(edge.instructionAddress)} | ${escapeCell(
            edge.to ?? "unresolved",
          )} | ${escapeCell(edge.toAddress)} | ${escapeCell(edge.kind)} |`,
        );
      }
    } else {
      lines.push("_No direct calls detected._");
    }
    if (graph.unresolvedTargets.length > 0) {
      lines.push(
        "",
        `- **Unresolved call targets:** ${graph.unresolvedTargets.map((value) => escapeCell(value)).join(", ")}`,
      );
    }
    if (graph.cycles.length > 0) {
      lines.push(
        "",
        `- **Recursion/cycles:** ${graph.cycles
          .map((cycle) => cycle.map((key) => escapeCell(key)).join(" -> "))
          .join("; ")}`,
      );
    }
  }
  lines.push("");

  lines.push("## Assets", "");
  if (manifest.assets.length === 0) {
    lines.push("_No extracted assets._");
  } else {
    lines.push("| Type | Format | Path | Kind |", "| --- | --- | --- | --- |");
    for (const asset of manifest.assets) {
      const kind = typeof asset.metadata.kind === "string" ? asset.metadata.kind : "—";
      lines.push(
        `| ${escapeCell(asset.type)} | ${escapeCell(asset.format)} | \`${asset.path}\` | ${escapeCell(kind)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Warnings", "");
  const warningLines = [
    ...manifest.header.warnings.map((warning) => `Header: ${normalizeListText(warning)}`),
    ...manifest.warnings.map((warning) => normalizeListText(warning)),
  ];
  if (warningLines.length === 0) {
    lines.push("_No warnings._");
  } else {
    for (const warning of warningLines) lines.push(`- ${warning}`);
  }
  lines.push("");

  return lines.join("\n");
}
