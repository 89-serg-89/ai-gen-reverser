import { describe, it, expect } from "vitest";
import { renderHeaderMarkdown } from "@ai-gen-reverser/extractor/core/report-renderer.js";
import { RomInfo } from "@ai-gen-reverser/contracts/types.js";

function sampleInfo(overrides: Partial<RomInfo> = {}): RomInfo {
  return {
    name: "TEST ROM (DOMESTIC)",
    copyright: "(C)TEST 2026.DEC",
    consoleName: "SEGA GENESIS",
    domesticName: "TEST ROM (DOMESTIC)",
    overseasName: "TEST ROM (OVERSEAS)",
    productType: "GM 00000000-00",
    region: "JUE",
    romStart: 0,
    romEnd: 0xffff,
    ramStart: 0xff0000,
    ramEnd: 0xffffff,
    checksum: 0x0ce6,
    calculatedChecksum: 0x0ce6,
    isValid: true,
    fileSize: 0x10000,
    entryPoint: 0x200,
    initialStackPointer: 0x00fffffc,
    warnings: [],
    ...overrides,
  };
}

describe("renderHeaderMarkdown", () => {
  it("детерминированно рендерит все поля RomInfo", () => {
    const md = renderHeaderMarkdown(sampleInfo(), { game: "test", romPath: "roms/test.gen" });
    expect(md).toBe(renderHeaderMarkdown(sampleInfo(), { game: "test", romPath: "roms/test.gen" }));
    expect(md).toContain("# ROM Header Report — TEST ROM (DOMESTIC)");
    expect(md).toContain("**Game:** test");
    expect(md).toContain("**ROM path:** roms/test.gen");
    expect(md).toContain("| Console | SEGA GENESIS |");
    expect(md).toContain("| Copyright | (C)TEST 2026.DEC |");
    expect(md).toContain("| Region | JUE |");
    expect(md).toContain("| File size | 65536 bytes (0x00010000) |");
    expect(md).toContain("| ROM start | 0x00000000 |");
    expect(md).toContain("| ROM end | 0x0000FFFF |");
    expect(md).toContain("| RAM start | 0x00FF0000 |");
    expect(md).toContain("| RAM end | 0x00FFFFFF |");
    expect(md).toContain("| Checksum (stored) | 0x0CE6 |");
    expect(md).toContain("| Checksum (calculated) | 0x0CE6 |");
    expect(md).toContain("| Checksum valid | yes |");
    expect(md).toContain("| Entry point (reset PC) | 0x00000200 |");
    expect(md).toContain("| Initial stack pointer (SSP) | 0x00FFFFFC |");
    expect(md).toContain("_No warnings._");
  });

  it("отражает невалидную чексумму, предупреждения и пустой region", () => {
    const md = renderHeaderMarkdown(
      sampleInfo({
        checksum: 0x1234,
        calculatedChecksum: 0x5678,
        isValid: false,
        region: "",
        warnings: ["Checksum mismatch", "Region не указан"],
      }),
    );
    expect(md).toContain("| Checksum (stored) | 0x1234 |");
    expect(md).toContain("| Checksum (calculated) | 0x5678 |");
    expect(md).toContain("| Checksum valid | no |");
    expect(md).toContain("| Region | — |");
    expect(md).toContain("- Checksum mismatch");
    expect(md).toContain("- Region не указан");
  });

  it("экранирует символ | в значениях таблицы", () => {
    const md = renderHeaderMarkdown(sampleInfo({ name: "A | B" }));
    expect(md).toContain("| Name | A \\| B |");
  });
});
