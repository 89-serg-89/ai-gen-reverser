import { RomInfo } from "@ai-gen-reverser/contracts/types.js";

export interface HeaderReportMeta {
  game?: string;
  romPath?: string;
}

function hex(value: number, width: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  return `0x${safe.toString(16).toUpperCase().padStart(width, "0")}`;
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

/** Детерминированный рендер отчёта о заголовке ROM. Числа/адреса не проходят через LLM. */
export function renderHeaderMarkdown(info: RomInfo, meta: HeaderReportMeta = {}): string {
  const title = info.name || info.domesticName || info.overseasName || "Unknown ROM";
  const rows: Array<[string, string]> = [
    ["Name", info.name],
    ["Console", info.consoleName],
    ["Copyright", info.copyright],
    ["Domestic name", info.domesticName],
    ["Overseas name", info.overseasName],
    ["Product type", info.productType],
    ["Region", info.region || "—"],
    ["File size", `${info.fileSize} bytes (${hex(info.fileSize, 8)})`],
    ["ROM start", hex(info.romStart, 8)],
    ["ROM end", hex(info.romEnd, 8)],
    ["RAM start", hex(info.ramStart, 8)],
    ["RAM end", hex(info.ramEnd, 8)],
    ["Checksum (stored)", hex(info.checksum, 4)],
    ["Checksum (calculated)", hex(info.calculatedChecksum, 4)],
    ["Checksum valid", info.isValid ? "yes" : "no"],
    ["Entry point (reset PC)", hex(info.entryPoint, 8)],
    ["Initial stack pointer (SSP)", hex(info.initialStackPointer, 8)],
  ];

  const lines: string[] = [`# ROM Header Report — ${title}`, ""];
  if (meta.game) lines.push(`- **Game:** ${meta.game}`);
  if (meta.romPath) lines.push(`- **ROM path:** ${meta.romPath}`);
  if (meta.game || meta.romPath) lines.push("");

  lines.push("## Header", "", "| Field | Value |", "| --- | --- |");
  for (const [field, value] of rows) {
    lines.push(`| ${field} | ${escapeCell(value || "—")} |`);
  }

  lines.push("", "## Warnings", "");
  if (info.warnings.length === 0) {
    lines.push("_No warnings._");
  } else {
    for (const warning of info.warnings) lines.push(`- ${warning}`);
  }
  lines.push("");

  return lines.join("\n");
}
