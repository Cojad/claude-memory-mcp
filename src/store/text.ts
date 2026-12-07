// Text helpers for search and duplicate detection.
// memory_fts uses the FTS5 trigram tokenizer: any substring of >= 3 characters
// can be matched with a quoted phrase. Shorter terms fall back to LIKE.

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "not", "but",
  "you", "your", "when", "then", "than", "into", "onto", "has", "have", "had", "use", "uses",
  "how", "why", "what", "apply", "should", "will", "can", "all", "any", "its", "our",
]);

/** Split text into word-ish tokens (letters/numbers runs; CJK runs kept together). */
export function tokenize(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ""))
    .filter((t) => t.length > 0);
}

/** Split a token into maximal runs of CJK vs. non-CJK characters. */
function splitScripts(token: string): string[] {
  const out: string[] = [];
  let cur = "";
  let curCjk: boolean | null = null;
  for (const ch of token) {
    const isCjk = CJK.test(ch);
    if (curCjk === null || isCjk === curCjk) cur += ch;
    else {
      out.push(cur);
      cur = ch;
    }
    curCjk = isCjk;
  }
  if (cur) out.push(cur);
  return out;
}

/** Search terms from a user query (as typed, split on whitespace/punctuation and script changes). */
export function queryTerms(query: string, max = 8): string[] {
  const terms: string[] = [];
  for (const tok of tokenize(query)) for (const part of splitScripts(tok)) if (!terms.includes(part)) terms.push(part);
  return terms.slice(0, max);
}

/** Quote a string as an FTS5 phrase. */
export function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Features for similarity: Latin words (>= 3 chars, minus stopwords) and CJK character bigrams.
 */
export function features(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of tokenize(text)) {
    for (const part of splitScripts(tok)) {
      const chars = [...part];
      if (CJK.test(chars[0] ?? "")) {
        if (chars.length === 1) out.add(part);
        for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!);
      } else if (part.length >= 3 && !STOPWORDS.has(part)) {
        out.add(part);
      }
    }
  }
  return out;
}

/**
 * FTS5 OR-query of trigram-searchable terms from free text (for candidate retrieval in
 * duplicate detection). Latin words >= 3 chars, CJK runs as 3-char windows.
 */
export function ftsQueryFromText(text: string, maxTerms = 40): string | null {
  const terms: string[] = [];
  const add = (t: string) => {
    if (!terms.includes(t) && terms.length < maxTerms) terms.push(t);
  };
  for (const tok of tokenize(text)) {
    for (const part of splitScripts(tok)) {
      const chars = [...part];
      if (CJK.test(chars[0] ?? "")) {
        if (chars.length <= 3) {
          if (chars.length === 3) add(part);
        } else {
          for (let i = 0; i + 3 <= chars.length; i += 2) add(chars.slice(i, i + 3).join(""));
        }
      } else if (part.length >= 3 && !STOPWORDS.has(part)) {
        add(part);
      }
    }
  }
  if (terms.length === 0) return null;
  return terms.map(ftsPhrase).join(" OR ");
}

/** Dice coefficient of two feature sets (0 when fewer than `minShared` features are shared). */
export function dice(a: Set<string>, b: Set<string>, minShared = 2): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  if (inter < minShared) return 0;
  return (2 * inter) / (a.size + b.size);
}

/** Similarity of two memories, 0..1: the better of description-vs-description and full-text. */
export function memorySimilarity(
  a: { description: string; text: string },
  b: { description: string; text: string },
): number {
  const d = dice(features(a.description), features(b.description));
  const f = dice(features(`${a.description}\n${a.text}`), features(`${b.description}\n${b.text}`));
  return Math.max(d, f);
}

/** Escape a string for use inside a LIKE pattern with ESCAPE '\'. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
