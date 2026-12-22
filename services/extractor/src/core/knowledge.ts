/**
 * RAG по локальной базе знаний `knowledge/` (Этап 6.2).
 *
 * Полностью детерминированный лексический поиск без внешних сервисов и эмбеддингов:
 * Markdown-документы режутся на секции по заголовкам, токенизируются (с простым стеммингом
 * для русского/английского) и ранжируются BM25-подобной оценкой. Агенты используют
 * `retrieveKnowledgeContext` для автоматической подстановки релевантной документации
 * и инструмент `search_knowledge` для уточняющих запросов по ходу анализа.
 */
import * as fs from "fs";
import * as path from "path";
import { getAppRoot } from "@ai-gen-reverser/contracts/node/path-guard.js";

export interface KnowledgeChunk {
  id: string;
  /** Путь документа вида `knowledge/sound-drivers.md`. */
  path: string;
  /** Заголовок документа (первый H1) или имя файла. */
  title: string;
  /** Цепочка заголовков секции, например `2. Z80 memory map > Таблица`. */
  heading: string;
  /** Текст секции без строк-заголовков. */
  content: string;
  /** Нормализованные токены (стемы) с учётом заголовка. */
  terms: string[];
}

export interface KnowledgeMatch {
  path: string;
  title: string;
  heading: string;
  content: string;
  score: number;
}

export interface KnowledgeSearchResult {
  query: string;
  terms: string[];
  matches: KnowledgeMatch[];
  totalChunks: number;
}

export interface KnowledgeSearchOptions {
  /** Максимум возвращаемых секций (1..20, по умолчанию 5). */
  maxResults?: number;
  /** Переопределить корень базы знаний (по умолчанию `KNOWLEDGE_PATH` или `<app>/knowledge`). */
  rootDir?: string;
}

export interface KnowledgeContextOptions extends KnowledgeSearchOptions {
  /** Максимальный размер контекста в символах (по умолчанию 3000). */
  maxChars?: number;
}

export interface KnowledgeContext {
  query: string;
  terms: string[];
  matches: KnowledgeMatch[];
  /** Готовый Markdown-фрагмент для вставки в промпт (пустая строка, если ничего не найдено). */
  text: string;
  truncated: boolean;
}

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_CHARS = 3000;
const MAX_CHUNK_CHARS = 1800;

const STOP_WORDS = new Set([
  // русские
  "и", "в", "во", "не", "что", "он", "на", "я", "с", "со", "как", "а", "то", "все", "она", "так",
  "его", "но", "да", "ты", "к", "у", "же", "вы", "за", "бы", "по", "только", "ее", "мне", "было",
  "вот", "от", "меня", "еще", "нет", "о", "из", "ему", "теперь", "когда", "даже", "ну", "вдруг",
  "ли", "если", "уже", "или", "ни", "быть", "был", "него", "до", "вас", "нибудь", "опять", "уж",
  "вам", "ведь", "там", "потом", "себя", "ничего", "ей", "может", "они", "тут", "где", "есть",
  "надо", "ней", "для", "мы", "тебя", "их", "чем", "была", "сам", "чтоб", "без", "будто", "чего",
  "раз", "тоже", "себе", "под", "будет", "ж", "тогда", "кто", "этот", "того", "потому", "этого",
  "какой", "совсем", "ним", "здесь", "этом", "один", "почти", "мой", "тем", "чтобы", "нее",
  "сейчас", "были", "куда", "зачем", "всех", "никогда", "можно", "при", "наконец", "два", "об",
  "другой", "хоть", "после", "над", "больше", "тот", "через", "эти", "нас", "про", "всего",
  "них", "какая", "много", "разве", "три", "эту", "моя", "впрочем", "хорошо", "свою", "этой",
  "перед", "иногда", "лучше", "чуть", "том", "нельзя", "такой", "им", "более", "всегда", "конечно",
  "всю", "между", "это", "этих", "тут", "эта", "эти", "кроме", "если", "это", "этот",
  // английские
  "the", "a", "an", "and", "or", "but", "if", "then", "else", "for", "of", "to", "in", "on", "at",
  "by", "with", "from", "as", "is", "are", "was", "were", "be", "been", "being", "it", "its",
  "this", "that", "these", "those", "not", "no", "do", "does", "did", "can", "could", "should",
  "would", "will", "shall", "may", "might", "must", "have", "has", "had", "into", "than", "too",
  "very", "so", "such", "about", "also", "there", "here", "when", "where", "which", "who", "what",
  "how", "why", "all", "any", "each", "both", "some", "more", "most", "other", "only", "own",
  "same", "just", "over", "under", "between", "through", "after", "before", "up", "down", "out",
  "off", "again", "further", "once", "you", "your", "we", "our", "they", "their", "he", "she",
  "his", "her", "them", "us", "i", "me", "my",
]);

/** Корень базы знаний: KNOWLEDGE_PATH или <app>/knowledge. */
export function getKnowledgeRoot(): string {
  return path.resolve(process.env.KNOWLEDGE_PATH || path.join(getAppRoot(), "knowledge"));
}

/** Нормализует и стеммит один токен (нижний регистр, ё→е, отсечение типовых окончаний). */
export function normalizeKnowledgeToken(raw: string): string {
  let token = raw.toLowerCase().replace(/ё/g, "е");
  if (!/^[a-z0-9а-я]+$/u.test(token)) {
    token = token.replace(/[^a-z0-9а-я]+/gu, "");
  }
  if (!token) return "";
  if (/[а-я]/u.test(token)) {
    if (token.length > 4) {
      const stripped = token.replace(
        /(ами|ями|ого|его|ому|ему|ыми|ими|ость|ение|ание|ов|ев|ам|ям|ах|ях|ом|ем|ой|ей|ий|ый|ая|яя|ое|ее|ые|ие|ую|юю|а|я|о|е|и|ы|у|ю|ь)$/u,
        "",
      );
      if (stripped.length >= 3) token = stripped;
    }
  } else if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) {
    token = token.slice(0, -1);
  }
  return token;
}

/** Разбивает текст на нормализованные токены без стоп-слов. */
export function tokenizeKnowledgeText(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.toLowerCase().replace(/ё/g, "е").match(/[a-z0-9а-я]+/gu) ?? []) {
    if (raw.length < 2) continue;
    if (STOP_WORDS.has(raw)) continue;
    const token = normalizeKnowledgeToken(raw);
    if (token.length >= 2 && !STOP_WORDS.has(token)) tokens.push(token);
  }
  return tokens;
}

interface ParsedSection {
  heading: string;
  content: string;
}

/** Режет Markdown-документ на секции по заголовкам, игнорируя заголовки внутри code fence. */
function parseMarkdownSections(markdown: string): { title: string; sections: ParsedSection[] } {
  const lines = markdown.split(/\r?\n/);
  let title = "";
  let inFence = false;
  const stack: Array<{ level: number; text: string }> = [];
  const sections: ParsedSection[] = [];
  let buffer: string[] = [];

  const flush = (): void => {
    const content = buffer.join("\n").trim();
    buffer = [];
    if (content.length > 0) {
      const heading = stack.map((entry) => entry.text).join(" > ");
      sections.push({ heading, content });
    }
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    const headingMatch = !inFence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (!headingMatch) {
      buffer.push(line);
      continue;
    }
    flush();
    const level = headingMatch[1].length;
    const text = headingMatch[2].trim();
    if (level === 1 && !title) title = text;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text });
  }
  flush();

  // Документ без заголовков — одна секция с именем файла в качестве заголовка.
  if (sections.length === 0) {
    const content = markdown.trim();
    if (content) sections.push({ heading: "", content });
  }
  return { title, sections };
}

/** Делит слишком длинную секцию на части по абзацам, не разрывая строки без необходимости. */
function splitLongSection(section: ParsedSection, maxChars = MAX_CHUNK_CHARS): ParsedSection[] {
  if (section.content.length <= maxChars) return [section];
  const parts: ParsedSection[] = [];
  const paragraphs = section.content.split(/\r?\n\s*\r?\n/);
  let current: string[] = [];
  let currentLength = 0;

  const flush = (): void => {
    if (current.length > 0) {
      parts.push({ heading: section.heading, content: current.join("\n\n") });
      current = [];
      currentLength = 0;
    }
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      flush();
      for (let offset = 0; offset < paragraph.length; offset += maxChars) {
        parts.push({ heading: section.heading, content: paragraph.slice(offset, offset + maxChars) });
      }
      continue;
    }
    const extra = current.length > 0 ? 2 : 0;
    if (currentLength + extra + paragraph.length > maxChars) flush();
    current.push(paragraph);
    currentLength += extra + paragraph.length;
  }
  flush();
  return parts;
}

function listMarkdownFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const result: string[] = [];
  const walk = (directory: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        walk(full);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        result.push(full);
      }
    }
  };
  walk(rootDir);
  return result;
}

interface KnowledgeIndex {
  chunks: KnowledgeChunk[];
  lengths: number[];
  averageLength: number;
  documentFrequency: Map<string, number>;
}

const cachedIndexes = new Map<string, { key: string; index: KnowledgeIndex }>();

function buildKnowledgeIndex(rootDir: string): KnowledgeIndex {
  const files = listMarkdownFiles(rootDir);
  const chunks: KnowledgeChunk[] = [];
  for (const file of files) {
    const markdown = fs.readFileSync(file, "utf-8");
    const parsed = parseMarkdownSections(markdown);
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    const docPath = `knowledge/${relative}`;
    const fallbackTitle = path.basename(file, path.extname(file));
    const title = parsed.title || fallbackTitle;
    const rawSections = parsed.sections.flatMap((section) => splitLongSection(section));
    for (let index = 0; index < rawSections.length; index++) {
      const section = rawSections[index];
      if (section.content.length < 20) continue;
      // Вес заголовка: токены заголовка/названия документа добавляются к терминам секции.
      const headingTerms = tokenizeKnowledgeText(`${title} ${section.heading}`);
      const contentTerms = tokenizeKnowledgeText(section.content);
      chunks.push({
        id: `${relative}#${index}`,
        path: docPath,
        title,
        heading: section.heading || title,
        content: section.content,
        terms: [...contentTerms, ...headingTerms, ...headingTerms],
      });
    }
  }

  const documentFrequency = new Map<string, number>();
  const lengths: number[] = [];
  for (const chunk of chunks) {
    lengths.push(chunk.terms.length);
    for (const term of new Set(chunk.terms)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const averageLength =
    lengths.length > 0 ? lengths.reduce((sum, length) => sum + length, 0) / lengths.length : 0;
  return { chunks, lengths, averageLength, documentFrequency };
}

function indexCacheKey(rootDir: string): string {
  const files = listMarkdownFiles(rootDir);
  return [
    rootDir,
    ...files.map((file) => {
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${file}:missing`;
      }
    }),
  ].join("|");
}

function loadKnowledgeIndex(rootDir: string): KnowledgeIndex {
  const key = indexCacheKey(rootDir);
  const cached = cachedIndexes.get(rootDir);
  if (cached && cached.key === key) return cached.index;
  const index = buildKnowledgeIndex(rootDir);
  cachedIndexes.set(rootDir, { key, index });
  return index;
}

/** Полный список секций базы знаний (для отладки/тестов). */
export function loadKnowledgeChunks(rootDir: string = getKnowledgeRoot()): KnowledgeChunk[] {
  return loadKnowledgeIndex(rootDir).chunks;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Лексический поиск по базе знаний: BM25-подобное ранжирование секций.
 * Пустой запрос/нет совпадений → пустой список matches.
 */
export function searchKnowledge(
  query: string,
  options: KnowledgeSearchOptions = {},
): KnowledgeSearchResult {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : getKnowledgeRoot();
  const index = loadKnowledgeIndex(rootDir);
  const queryTerms = [...new Set(tokenizeKnowledgeText(typeof query === "string" ? query : ""))];
  const maxResults = clampInt(options.maxResults, DEFAULT_MAX_RESULTS, 1, 20);
  if (queryTerms.length === 0 || index.chunks.length === 0) {
    return { query, terms: queryTerms, matches: [], totalChunks: index.chunks.length };
  }

  const total = index.chunks.length;
  const k1 = 1.2;
  const b = 0.75;
  const weighted: Array<{ index: number; score: number }> = [];

  for (let i = 0; i < index.chunks.length; i++) {
    const chunk = index.chunks[i];
    const length = index.lengths[i];
    const frequencies = new Map<string, number>();
    for (const term of chunk.terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);

    let score = 0;
    let matchedTerms = 0;
    for (const term of queryTerms) {
      const tf = frequencies.get(term) ?? 0;
      if (tf === 0) continue;
      matchedTerms++;
      const df = index.documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      const norm = index.averageLength > 0 ? length / index.averageLength : 1;
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * norm)));
    }
    if (score > 0) {
      // Покрытие запроса: секции, где встречаются все термины, полезнее случайных совпадений.
      score *= 1 + matchedTerms / queryTerms.length;
      weighted.push({ index: i, score });
    }
  }

  weighted.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.index - right.index;
  });

  const matches: KnowledgeMatch[] = weighted.slice(0, maxResults).map(({ index: chunkIndex, score }) => {
    const chunk = index.chunks[chunkIndex];
    return {
      path: chunk.path,
      title: chunk.title,
      heading: chunk.heading,
      content: chunk.content,
      score: Math.round(score * 1000) / 1000,
    };
  });

  return { query, terms: queryTerms, matches, totalChunks: total };
}

/** Форматирует найденные секции в Markdown для промпта/ответа с ограничением по символам. */
export function formatKnowledgeMatches(
  matches: KnowledgeMatch[],
  maxChars: number = DEFAULT_MAX_CHARS,
): { text: string; truncated: boolean } {
  const limit = clampInt(maxChars, DEFAULT_MAX_CHARS, 1, 100_000);
  const parts: string[] = [];
  let used = 0;
  let truncated = false;

  for (const match of matches) {
    const header = `### ${match.path} — ${match.heading}`;
    const block = `${header}\n${match.content}`;
    const separator = parts.length > 0 ? "\n\n" : "";
    const available = limit - used - separator.length;
    if (block.length <= available) {
      parts.push(block);
      used += separator.length + block.length;
      continue;
    }
    truncated = true;
    if (available > 0) {
      const fragment = available > 1 ? `${block.slice(0, available - 1)}…` : "…";
      parts.push(fragment);
    }
    break;
  }

  const text = parts.join("\n\n");
  return { text: text.length <= limit ? text : text.slice(0, limit), truncated };
}

/** Поиск + готовый контекст для вставки в промпт. */
export function retrieveKnowledgeContext(
  query: string,
  options: KnowledgeContextOptions = {},
): KnowledgeContext {
  const result = searchKnowledge(query, options);
  const formatted = formatKnowledgeMatches(result.matches, options.maxChars ?? DEFAULT_MAX_CHARS);
  return {
    query: result.query,
    terms: result.terms,
    matches: result.matches,
    text: formatted.text,
    truncated: formatted.truncated,
  };
}

/**
 * Готовая секция промпта с автоматически подобранной документацией.
 * Возвращает пустую строку, если по запросу ничего не найдено.
 */
export function buildKnowledgePromptSection(
  query: string,
  options: KnowledgeContextOptions = {},
): string {
  const context = retrieveKnowledgeContext(query, options);
  if (!context.text) return "";
  return [
    "Справочная документация из knowledge/ (подобрана автоматически по задаче;",
    "для уточнений вызывай инструмент search_knowledge):",
    "",
    context.text,
  ].join("\n");
}
