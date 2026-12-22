import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildKnowledgePromptSection,
  formatKnowledgeMatches,
  getKnowledgeRoot,
  loadKnowledgeChunks,
  normalizeKnowledgeToken,
  retrieveKnowledgeContext,
  searchKnowledge,
  tokenizeKnowledgeText,
} from "@ai-gen-reverser/extractor/core/knowledge.js";
import { KnowledgeSearchTool } from "@ai-gen-reverser/extractor/tools/knowledge-search-tool.js";
import { LogicAnalyzerAgent } from "@ai-gen-reverser/extractor/agents/logic-analyzer-agent.js";
import { AssetHunterAgent } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { SoundHunterAgent } from "@ai-gen-reverser/extractor/agents/sound-hunter-agent.js";
import { removeDirQuietly } from "./helpers/fixture-rom.js";

let tmpRoot: string;

function writeDoc(name: string, content: string): void {
  const file = path.join(tmpRoot, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf-8");
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gen-knowledge-"));
});

afterEach(() => {
  removeDirQuietly(tmpRoot);
});

describe("knowledge: токенизация и нормализация", () => {
  it("стеммит русские и английские словоформы и убирает стоп-слова", () => {
    expect(normalizeKnowledgeToken("палитры")).toBe(normalizeKnowledgeToken("палитра"));
    expect(normalizeKnowledgeToken("драйверов")).toBe(normalizeKnowledgeToken("драйвер"));
    expect(normalizeKnowledgeToken("Registers")).toBe("register");
    expect(normalizeKnowledgeToken("VDP")).toBe("vdp");
    expect(normalizeKnowledgeToken("Ёмкость")).toBe(normalizeKnowledgeToken("емкость"));

    const tokens = tokenizeKnowledgeText("The VDP registers and палитры для звука");
    expect(tokens).not.toContain("the");
    expect(tokens).not.toContain("and");
    expect(tokens).not.toContain("для");
    expect(tokens).toContain("register");
    expect(tokens).toContain("звук");
  });
});

describe("knowledge: индекс реальной базы knowledge/", () => {
  it("загружает секции документов с уникальными id и путями knowledge/", () => {
    const chunks = loadKnowledgeChunks();
    expect(chunks.length).toBeGreaterThan(10);
    const ids = new Set(chunks.map((chunk) => chunk.id));
    expect(ids.size).toBe(chunks.length);
    expect(chunks.every((chunk) => chunk.path.startsWith("knowledge/"))).toBe(true);
    expect(chunks.some((chunk) => chunk.path === "knowledge/sound-drivers.md")).toBe(true);
    expect(chunks.some((chunk) => chunk.path === "knowledge/logic-patterns.md")).toBe(true);
  });

  it("находит документацию по VDP/палитре, звуковому драйверу и логике", () => {
    const vdp = searchKnowledge("VDP палитра CRAM регистры");
    expect(vdp.matches.length).toBeGreaterThan(0);
    expect(
      vdp.matches.some(
        (match) =>
          match.path === "knowledge/vdp-registers.md" || match.path === "knowledge/genesis-memory-map.md",
      ),
    ).toBe(true);

    const ports = searchKnowledge("VDP ports 0xC00000 0xC00004 status memory map");
    expect(ports.matches[0].path).toBe("knowledge/genesis-memory-map.md");

    const sound = searchKnowledge("GEMS Z80 sound driver music bank track format");
    expect(sound.matches[0].path).toBe("knowledge/sound-drivers.md");

    const logic = searchKnowledge("readJoystickInput controller 0xA10003 VBlank logic patterns");
    expect(logic.matches[0].path).toBe("knowledge/logic-patterns.md");

    const conversion = searchKnowledge("M68k to TypeScript converter unsupported instructions");
    // emulator.md тоже упоминает неподдерживаемые опкоды, поэтому проверяем попадание в топ-3, а не строго 1-е место.
    expect(conversion.matches.slice(0, 3).some((match) => match.path === "knowledge/m68k-to-ts.md")).toBe(true);
  });

  it("возвращает пустой результат для пустого или бессмысленного запроса", () => {
    expect(searchKnowledge("").matches).toEqual([]);
    expect(searchKnowledge("   ...   ").matches).toEqual([]);
    expect(searchKnowledge("zzzzqqqqxxxx").matches).toEqual([]);
  });

  it("формирует Markdown-контекст и ограничивает его maxChars", () => {
    const full = retrieveKnowledgeContext("GEMS music bank", { maxChars: 10000 });
    expect(full.text).toContain("knowledge/sound-drivers.md —");
    expect(full.truncated).toBe(false);

    const limited = retrieveKnowledgeContext("GEMS music bank", { maxChars: 400, maxResults: 3 });
    expect(limited.text.length).toBeLessThanOrEqual(400);
    expect(limited.truncated).toBe(true);

    const section = buildKnowledgePromptSection("GEMS music bank");
    expect(section).toContain("search_knowledge");
    expect(section).toContain("knowledge/sound-drivers.md");
    expect(buildKnowledgePromptSection("zzzzqqqqxxxx")).toBe("");
  });
});

describe("knowledge: кастомный корень и разбиение Markdown", () => {
  it("режет по заголовкам, игнорирует заголовки в code fence и ранжирует релевантную секцию", () => {
    writeDoc(
      "vdp.md",
      [
        "# VDP Guide",
        "",
        "## Palette",
        "",
        "CRAM palette stores 64 colors encoded as BGR 3-bit words in video memory.",
        "",
        "## Code",
        "",
        "```md",
        "# Not a real heading",
        "```",
        "",
        "VDP control port is at 0xC00004 and data port at 0xC00000.",
      ].join("\n"),
    );
    writeDoc(
      "sound.md",
      [
        "# Sound Guide",
        "",
        "## Driver",
        "",
        "The Z80 sound driver GEMS uses a music bank with song headers and note events.",
      ].join("\n"),
    );

    const chunks = loadKnowledgeChunks(tmpRoot);
    expect(chunks.some((chunk) => chunk.heading.includes("Not a real heading"))).toBe(false);
    expect(chunks.every((chunk) => chunk.path.startsWith("knowledge/"))).toBe(true);

    const result = searchKnowledge("sound driver GEMS music note", { rootDir: tmpRoot, maxResults: 1 });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].path).toBe("knowledge/sound.md");
    expect(result.matches[0].title).toBe("Sound Guide");
    expect(result.matches[0].heading).toContain("Driver");
    expect(result.matches[0].score).toBeGreaterThan(0);
  });

  it("отсутствующий корень базы знаний не роняет поиск", () => {
    const result = searchKnowledge("VDP palette", { rootDir: path.join(tmpRoot, "missing") });
    expect(result.matches).toEqual([]);
    expect(result.totalChunks).toBe(0);
  });

  it("getKnowledgeRoot уважает KNOWLEDGE_PATH", () => {
    const previous = process.env.KNOWLEDGE_PATH;
    process.env.KNOWLEDGE_PATH = tmpRoot;
    try {
      expect(getKnowledgeRoot()).toBe(path.resolve(tmpRoot));
    } finally {
      if (previous === undefined) delete process.env.KNOWLEDGE_PATH;
      else process.env.KNOWLEDGE_PATH = previous;
    }
  });
});

describe("knowledge: инструмент search_knowledge", () => {
  it("возвращает найденные секции и отформатированный текст", async () => {
    writeDoc(
      "compression.md",
      "# Compression\n\n## LZSS\n\nLZSS stores back-references as offset and length pairs for graphics and plane streams.",
    );
    const tool = new KnowledgeSearchTool({ rootDir: tmpRoot });
    const result = await tool.execute({ query: "LZSS graphics back-references", maxChars: 500 });
    expect(result.success).toBe(true);
    const data = result.data as {
      matches: Array<{ path: string; heading: string; score: number }>;
      text: string;
      truncated: boolean;
    };
    expect(data.matches).toHaveLength(1);
    expect(data.matches[0].path).toBe("knowledge/compression.md");
    expect(data.matches[0].heading).toContain("LZSS");
    expect(data.text).toContain("offset and length pairs");
    expect(data.truncated).toBe(false);
  });

  it("валидирует query и сообщает note при отсутствии совпадений", async () => {
    const tool = new KnowledgeSearchTool({ rootDir: tmpRoot });
    const invalid = await tool.execute({ query: "  " });
    expect(invalid.success).toBe(false);
    expect(invalid.error).toMatch(/query is required/);

    writeDoc("a.md", "# A\n\n## B\n\nSome VDP palette content here.");
    const empty = await tool.execute({ query: "zzzzqqqq", maxResults: 2 });
    expect(empty.success).toBe(true);
    const data = empty.data as { matches: unknown[]; note?: string };
    expect(data.matches).toEqual([]);
    expect(data.note).toMatch(/No matching sections/);
  });
});

describe("knowledge: агенты подключают RAG", () => {
  it("LLM-агенты имеют инструмент search_knowledge", () => {
    expect(new LogicAnalyzerAgent().tools.some((tool) => tool.name === "search_knowledge")).toBe(true);
    expect(new AssetHunterAgent().tools.some((tool) => tool.name === "search_knowledge")).toBe(true);
    expect(new SoundHunterAgent().tools.some((tool) => tool.name === "search_knowledge")).toBe(true);
  });

  it("formatKnowledgeMatches укладывается в лимит и помечает усечение", () => {
    const matches = searchKnowledge("GEMS Z80 sound driver music bank").matches;
    expect(matches.length).toBeGreaterThan(0);
    const for250 = formatKnowledgeMatches(matches, 250);
    expect(for250.text.length).toBeLessThanOrEqual(250);
    expect(for250.truncated).toBe(true);
    for (const limit of [1, 10, 50, 199]) {
      const small = formatKnowledgeMatches(matches, limit);
      expect(small.text.length).toBeLessThanOrEqual(limit);
      expect(small.truncated).toBe(true);
    }
  });

  it("инвалидирует индекс при изменении файла и кеширует разные rootDir независимо", () => {
    const rootA = path.join(tmpRoot, "a");
    const rootB = path.join(tmpRoot, "b");
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.writeFileSync(path.join(rootA, "a.md"), "# Alpha\n\n## One\n\nalpha unique keyword content here.");
    fs.writeFileSync(path.join(rootB, "b.md"), "# Beta\n\n## Two\n\nbeta unique keyword content here.");

    expect(searchKnowledge("alpha unique keyword", { rootDir: rootA }).matches[0]?.path).toBe("knowledge/a.md");
    expect(searchKnowledge("beta unique keyword", { rootDir: rootB }).matches[0]?.path).toBe("knowledge/b.md");
    // Повторный вызов с другим rootDir не должен возвращать индекс первого.
    expect(searchKnowledge("beta unique keyword", { rootDir: rootB }).matches[0]?.path).toBe("knowledge/b.md");
    expect(searchKnowledge("alpha unique keyword", { rootDir: rootA }).matches[0]?.path).toBe("knowledge/a.md");

    // Изменение файла должно инвалидировать кеш (новый термин без перезапуска).
    fs.writeFileSync(path.join(rootA, "a.md"), "# Alpha\n\n## One\n\ngamma replacement keyword content here.");
    expect(searchKnowledge("gamma replacement", { rootDir: rootA }).matches).toHaveLength(1);
    expect(searchKnowledge("unique", { rootDir: rootA }).matches).toHaveLength(0);
  });

  it("инструмент возвращает честный лимит maxChars < 200 и пустой результат для отсутствующего корня", async () => {
    writeDoc(
      "compression.md",
      "# Compression\n\n## LZSS\n\nLZSS stores back-references as offset and length pairs for graphics and plane streams.",
    );
    const tool = new KnowledgeSearchTool({ rootDir: tmpRoot });
    const result = await tool.execute({ query: "LZSS graphics back-references", maxChars: 50 });
    expect(result.success).toBe(true);
    const data = result.data as { text: string; truncated: boolean };
    expect(data.text.length).toBeLessThanOrEqual(50);
    expect(data.truncated).toBe(true);

    const missing = new KnowledgeSearchTool({ rootDir: path.join(tmpRoot, "does-not-exist") });
    const empty = await missing.execute({ query: "VDP palette", maxChars: 50 });
    expect(empty.success).toBe(true);
    expect((empty.data as { matches: unknown[]; text: string }).matches).toEqual([]);
    expect((empty.data as { text: string }).text).toBe("");
  });
});
