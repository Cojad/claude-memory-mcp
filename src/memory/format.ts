// Native Claude Code memory file format: parse, serialize, validate, and MEMORY.md index.
// Runtime-agnostic: no Node built-ins, no dependencies. The YAML frontmatter parser
// supports only the subset used by memory files (see parseFrontmatter).

import {
  DEFAULT_INDEX_LIMITS,
  MEMORY_TYPES,
  type IndexEntry,
  type IndexLimits,
  type Memory,
  type MemoryType,
  type ParseResult,
  type ValidationError,
} from "./types";
import { detectSecrets } from "./secrets";
import { NAME_MAX_LENGTH, NAME_RE } from "./paths";

export const DESCRIPTION_MAX_LENGTH = 150;
export const RELATED_PREFIX = "相關:";

const WHY_RE = /^\*\*Why(?::\*\*|\*\*:)[ \t]*(.*?)\s*$/;
const HOW_RE = /^\*\*How to apply(?::\*\*|\*\*:)[ \t]*(.*?)\s*$/;
/**
 * Only slug-shaped links count as memory links, so `[[ -f x ]]` in shell snippets or
 * wiki-style [[Some Page]] text are left alone.
 */
const LINK_RE = /\[\[([a-z0-9]+(?:-[a-z0-9]+)*)\]\]/g;
/** A line holding only the related prefix plus [[links]]. "Related:" is accepted on input. */
const RELATED_LINE_RE = /^\s*(?:相關|Related)\s*[:：]\s*(?:\[\[[a-z0-9]+(?:-[a-z0-9]+)*\]\]\s*)+$/;

// ---------------------------------------------------------------------------
// Frontmatter (strict YAML subset)
// ---------------------------------------------------------------------------

type FrontValue = string | Record<string, string>;

/**
 * Supported: `key: scalar` at column 0; `key:` (empty) followed by indented
 * `  sub: scalar` lines (one nesting level); blank lines and `# comment` lines.
 * Scalars may be plain, "double-quoted" (\" \\ \n \t \uXXXX escapes) or 'single-quoted'
 * ('' escape). Plain scalars are taken literally (no inline `# comment` stripping).
 * Not supported (error): block scalars (| >), flow collections, lists, deeper nesting,
 * duplicate keys.
 */
function parseFrontmatter(
  lines: string[],
): { ok: true; data: Record<string, FrontValue> } | { ok: false; errors: ValidationError[] } {
  const data: Record<string, FrontValue> = {};
  const errors: ValidationError[] = [];
  let currentMap: Record<string, string> | null = null;
  const err = (lineNo: number, message: string) =>
    errors.push({ field: "frontmatter", message: `第 ${lineNo} 行: ${message}` });

  lines.forEach((line, i) => {
    const lineNo = i + 2; // line 1 is the opening ---
    if (line.trim() === "" || /^\s*#/.test(line)) return;
    const indented = /^\s/.test(line);
    const m = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:(?:\s+(.*?))?\s*$/.exec(line);
    if (!m) {
      err(lineNo, `無法解析 (只支援 key: value): ${JSON.stringify(line)}`);
      return;
    }
    const key = m[1] ?? "";
    const raw = m[2] ?? "";
    if (indented) {
      if (!currentMap) {
        err(lineNo, `縮排的 ${key} 沒有上層 key`);
        return;
      }
      if (raw === "") {
        err(lineNo, `不支援超過一層的巢狀 (${key})`);
        return;
      }
      if (key in currentMap) {
        err(lineNo, `重複的 key: ${key}`);
        return;
      }
      const v = parseScalar(raw);
      if (v === null) err(lineNo, `不支援的值: ${raw}`);
      else currentMap[key] = v;
      return;
    }
    if (key in data) {
      err(lineNo, `重複的 key: ${key}`);
      currentMap = null;
      return;
    }
    if (raw === "") {
      currentMap = {};
      data[key] = currentMap;
      return;
    }
    currentMap = null;
    const v = parseScalar(raw);
    if (v === null) err(lineNo, `不支援的值: ${raw}`);
    else data[key] = v;
  });

  return errors.length ? { ok: false, errors } : { ok: true, data };
}

function parseScalar(raw: string): string | null {
  const s = raw.trim();
  if (s.startsWith('"')) {
    if (s.length < 2 || !s.endsWith('"')) return null;
    let out = "";
    const inner = s.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '"') return null; // unescaped quote inside
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const n = inner[++i];
      if (n === undefined) return null;
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === '"' || n === "\\" || n === "/") out += n;
      else if (n === "u") {
        const hex = inner.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else return null;
    }
    return out;
  }
  if (s.startsWith("'")) {
    if (s.length < 2 || !s.endsWith("'")) return null;
    const inner = s.slice(1, -1);
    if (inner.replace(/''/g, "").includes("'")) return null;
    return inner.replace(/''/g, "'");
  }
  if (/^[|>]/.test(s) || /^[\[{]/.test(s)) return null;
  return s;
}

const YAML_RESERVED = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d[\d_]*)?\.?\d+(?:e[-+]?\d+)?)$/i;

function needsQuotes(s: string): boolean {
  return (
    s === "" ||
    /: /.test(s) ||
    /:$/.test(s) ||
    s.includes("#") ||
    s !== s.trim() ||
    /^[-?:,\[\]{}&*!|>'"%@`]/.test(s) ||
    /[\n\r\t\\]/.test(s) ||
    YAML_RESERVED.test(s)
  );
}

function yamlScalar(s: string): string {
  if (!needsQuotes(s)) return s;
  return (
    '"' +
    s
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

// ---------------------------------------------------------------------------
// Body helpers
// ---------------------------------------------------------------------------

function uniq(xs: string[]): string[] {
  return [...new Set(xs)];
}

function extractLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(LINK_RE)) out.push(m[1] ?? "");
  return out;
}

/** Trim leading/trailing blank lines and trailing whitespace on the last line. */
function trimBlock(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/**
 * Canonical form of a memory: body / why / howToApply trimmed (empty → undefined),
 * related = dedupe([...[[links]] in body, ...related]). Description, name, type, modified
 * are kept as given. parseMemoryFile(serializeMemory(m)) deep-equals normalizeMemory(m)
 * for any m that passes validateMemory.
 */
export function normalizeMemory(m: Memory): Memory {
  const body = trimBlock(m.body);
  const out: Memory = {
    name: m.name,
    description: m.description,
    type: m.type,
    body,
    related: uniq([...extractLinks(body), ...m.related.map((r) => r.trim())]).filter(Boolean),
  };
  const why = m.why?.trim();
  const how = m.howToApply?.trim();
  if (why) out.why = why;
  if (how) out.howToApply = how;
  if (m.modified !== undefined) out.modified = m.modified;
  return out;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

export function parseMemoryFile(content: string, filename: string): ParseResult {
  const text = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  if ((lines[0] ?? "").trimEnd() !== "---") {
    return { ok: false, errors: [{ field: "frontmatter", message: "檔案必須以 --- 開頭的 frontmatter 開始" }] };
  }
  const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  if (close < 0) {
    return { ok: false, errors: [{ field: "frontmatter", message: "frontmatter 缺少結尾的 ---" }] };
  }
  const fm = parseFrontmatter(lines.slice(1, close));
  if (!fm.ok) return { ok: false, errors: fm.errors };
  const data = fm.data;

  const errors: ValidationError[] = [];
  const str = (key: string): string | undefined => {
    const v = data[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") {
      errors.push({ field: "frontmatter", message: `${key} 必須是字串` });
      return undefined;
    }
    return v;
  };
  const name = str("name") ?? "";
  const description = str("description") ?? "";
  const modified = str("modified");
  const legacyType = str("type");
  let type: string | undefined;
  const meta = data["metadata"];
  if (meta !== undefined) {
    if (typeof meta === "string") errors.push({ field: "frontmatter", message: "metadata 必須是 mapping" });
    else type = meta["type"];
  }
  if (type !== undefined && legacyType !== undefined && type !== legacyType) {
    errors.push({ field: "type", message: `metadata.type (${type}) 與 type (${legacyType}) 不一致` });
  }
  type = type ?? legacyType ?? "";
  if (errors.length) return { ok: false, errors };

  // Body: pull out Why / How to apply lines and a trailing related line.
  const bodyLines = lines.slice(close + 1);
  let why: string | undefined;
  let howToApply: string | undefined;
  const kept: string[] = [];
  let removedSinceKept = false;
  for (const line of bodyLines) {
    const w = why === undefined ? WHY_RE.exec(line) : null;
    const h = !w && howToApply === undefined ? HOW_RE.exec(line) : null;
    if (w) {
      why = w[1] ?? "";
      removedSinceKept = true;
      continue;
    }
    if (h) {
      howToApply = h[1] ?? "";
      removedSinceKept = true;
      continue;
    }
    // Collapse the blank lines that surrounded a removed line.
    if (removedSinceKept && line.trim() === "" && (kept[kept.length - 1] ?? "").trim() === "") continue;
    removedSinceKept = false;
    kept.push(line);
  }
  while (kept.length && (kept[kept.length - 1] ?? "").trim() === "") kept.pop();
  const relatedFromLine: string[] = [];
  const last = kept[kept.length - 1];
  if (last !== undefined && RELATED_LINE_RE.test(last)) {
    relatedFromLine.push(...extractLinks(last));
    kept.pop();
  }
  const body = trimBlock(kept.join("\n"));

  const memory: Memory = {
    name,
    description,
    type: type as MemoryType,
    body,
    related: uniq([...extractLinks(body), ...relatedFromLine]),
  };
  if (why !== undefined && why !== "") memory.why = why;
  if (howToApply !== undefined && howToApply !== "") memory.howToApply = howToApply;
  if (modified !== undefined) memory.modified = modified;

  const verrs = validateMemory(memory, filename);
  return verrs.length ? { ok: false, errors: verrs } : { ok: true, memory };
}

// ---------------------------------------------------------------------------
// Serialize
// ---------------------------------------------------------------------------

export function serializeMemory(m: Memory): string {
  const n = normalizeMemory(m);
  const out: string[] = ["---", `name: ${yamlScalar(n.name)}`, `description: ${yamlScalar(n.description)}`];
  if (n.modified !== undefined) out.push(`modified: ${yamlScalar(n.modified)}`);
  out.push("metadata:", `  type: ${yamlScalar(n.type)}`, "---", "", n.body);
  const wh: string[] = [];
  if (n.why) wh.push(`**Why:** ${n.why}`);
  if (n.howToApply) wh.push(`**How to apply:** ${n.howToApply}`);
  if (wh.length) out.push("", ...wh);
  if (n.related.length) out.push("", `${RELATED_PREFIX} ${n.related.map((r) => `[[${r}]]`).join(" ")}`);
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

function nameErrors(name: string, field: string, label: string): ValidationError[] {
  const errs: ValidationError[] = [];
  if (!NAME_RE.test(name)) errs.push({ field, message: `${label} 必須是 kebab-case (a-z0-9 與 -): ${JSON.stringify(name)}` });
  if (name.length > NAME_MAX_LENGTH) errs.push({ field, message: `${label} 不能超過 ${NAME_MAX_LENGTH} 字元` });
  if (name === "memory") errs.push({ field, message: `${label} 不能是保留字 "memory" (會與 MEMORY.md 衝突)` });
  return errs;
}

export function validateMemory(m: Memory, filename?: string): ValidationError[] {
  const errs: ValidationError[] = [];

  errs.push(...nameErrors(m.name, "name", "name"));
  if (filename !== undefined) {
    const base = filename.slice(filename.lastIndexOf("/") + 1);
    if (!base.endsWith(".md")) errs.push({ field: "path", message: `檔名必須以 .md 結尾: ${base}` });
    else if (base.slice(0, -3) !== m.name)
      errs.push({ field: "name", message: `name (${m.name}) 必須等於檔名 (${base.slice(0, -3)})` });
  }

  if (m.description.trim() === "") errs.push({ field: "description", message: "description 不能是空的" });
  if (/[\r\n]/.test(m.description)) errs.push({ field: "description", message: "description 必須是單行" });
  if (m.description.length > DESCRIPTION_MAX_LENGTH)
    errs.push({ field: "description", message: `description 不能超過 ${DESCRIPTION_MAX_LENGTH} 字元` });

  if (!(MEMORY_TYPES as readonly string[]).includes(m.type))
    errs.push({ field: "type", message: `type 必須是 ${MEMORY_TYPES.join(" / ")}: ${JSON.stringify(m.type)}` });

  const needsWhy = m.type === "feedback" || m.type === "project";
  for (const [field, label, value] of [
    ["why", "Why", m.why],
    ["how_to_apply", "How to apply", m.howToApply],
  ] as const) {
    if (value !== undefined && /[\r\n]/.test(value)) errs.push({ field, message: `**${label}:** 必須是單行` });
    if (needsWhy && (value === undefined || value.trim() === ""))
      errs.push({ field, message: `${m.type} 記憶必須有 **${label}:**` });
  }

  if (m.body.trim() === "") errs.push({ field: "body", message: "內容 (body) 不能是空的" });
  const bodyLines = m.body.replace(/\r\n?/g, "\n").split("\n");
  if (bodyLines.some((l) => WHY_RE.test(l) || HOW_RE.test(l)))
    errs.push({ field: "body", message: "body 不能包含 **Why:** / **How to apply:** 行, 請放在 why / howToApply 欄位" });
  const lastLine = trimBlock(m.body).split("\n").pop() ?? "";
  if (RELATED_LINE_RE.test(lastLine))
    errs.push({ field: "body", message: `body 最後一行不能是「${RELATED_PREFIX}」連結行, 請放在 related 欄位` });

  for (const r of m.related) errs.push(...nameErrors(r, "related", `related 項目 ${JSON.stringify(r)}`));

  const texts = [m.name, m.description, m.body, m.why ?? "", m.howToApply ?? "", ...m.related];
  const seen = new Set<string>();
  for (const t of texts) {
    for (const f of detectSecrets(t)) {
      const key = f.rule + "\u0000" + f.excerpt;
      if (seen.has(key)) continue;
      seen.add(key);
      errs.push({ field: "secret", message: `偵測到疑似秘密 (${f.rule}: ${f.excerpt}): 秘密不能存進記憶` });
    }
  }

  return errs;
}

// ---------------------------------------------------------------------------
// MEMORY.md index
// ---------------------------------------------------------------------------

/** "ship-flow" → "Ship flow". */
export function titleFromName(name: string): string {
  const words = name.split("-").filter(Boolean).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Truncate to at most `max` UTF-16 units including the trailing "…" (never splits a surrogate pair). */
function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = Math.max(0, max - 1);
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return s.slice(0, cut) + "…";
}

function indexLine(e: IndexEntry, maxChars: number): string {
  const desc = e.description.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return truncate(`- [${titleFromName(e.name)}](${e.name}.md) — ${desc}`, maxChars);
}

export function omittedLine(n: number): string {
  return `- 其餘 ${n} 條請用 recall 搜尋`;
}

function time(s: string): number {
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Build the native MEMORY.md: one `- [Title](name.md) — description` line per entry,
 * ordered by type (user, feedback, project, reference) then newest updatedAt first,
 * then name. Lines are truncated to maxLineChars. If the whole list does not fit in
 * maxLines / maxBytes (UTF-8, content including the trailing newline), the lowest
 * priority entries are dropped and a final `- 其餘 N 條請用 recall 搜尋` line is added
 * (counted against the limits). No entries → content is "" (empty file).
 */
export function buildIndex(
  entries: IndexEntry[],
  limits: IndexLimits = DEFAULT_INDEX_LIMITS,
): { content: string; omitted: number } {
  if (entries.length === 0) return { content: "", omitted: 0 };
  const typeRank = (t: string) => {
    const i = (MEMORY_TYPES as readonly string[]).indexOf(t);
    return i < 0 ? MEMORY_TYPES.length : i;
  };
  const sorted = [...entries].sort(
    (a, b) =>
      typeRank(a.type) - typeRank(b.type) ||
      time(b.updatedAt) - time(a.updatedAt) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const enc = new TextEncoder();
  const lines = sorted.map((e) => indexLine(e, limits.maxLineChars));
  const sizes = lines.map((l) => enc.encode(l).length + 1); // + "\n"
  const total = lines.length;

  // Largest prefix that fits without a footer.
  let k = 0;
  let bytes = 0;
  while (k < total && k + 1 <= limits.maxLines && bytes + (sizes[k] ?? 0) <= limits.maxBytes) {
    bytes += sizes[k] ?? 0;
    k++;
  }
  if (k === total) return { content: lines.join("\n") + "\n", omitted: 0 };

  // Shrink until prefix + footer fits.
  for (;;) {
    const footer = truncate(omittedLine(total - k), limits.maxLineChars);
    const fb = enc.encode(footer).length + 1;
    if ((k + 1 <= limits.maxLines && bytes + fb <= limits.maxBytes) || k === 0) {
      const body = lines.slice(0, k);
      body.push(footer);
      return { content: body.join("\n") + "\n", omitted: total - k };
    }
    k--;
    bytes -= sizes[k] ?? 0;
  }
}
