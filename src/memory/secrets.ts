// Secret detection for memory content (PLAN 4.4).
// Runtime-agnostic: no Node built-ins, no dependencies.
//
// Three layers:
//   1. Known token formats (AWS, GitHub, OpenAI, Anthropic, Slack, PEM, JWT, npm,
//      Google, Stripe) and URLs with embedded credentials.
//   2. Keyword assignment: `password: xxx`, `API_KEY=xxx`, ...
//   3. High-entropy strings (>= 32 chars, Shannon entropy >= HIGH_ENTROPY_THRESHOLD,
//      mixed character classes, digits interleaved with letters).
//
// Deliberately NOT flagged by the entropy rule: pure hex strings of any length
// (git SHAs, MD5 / SHA-1 / SHA-256 digests), UUIDs, ULIDs (< 32 chars), anything
// inside a URL without credentials (doc IDs in reference links), slugs and paths
// whose segments are plain words.

import type { SecretFinding } from "./types";

/** Shannon entropy (bits per char) a >= 32-char token must reach to be flagged. */
// Tuned on random base62 / base64 / [a-z0-9] tokens (miss rate < 0.6% at 32 chars,
// ~0% at 40+) vs. English identifiers and slugs (see test/unit/secrets.test.ts).
export const HIGH_ENTROPY_THRESHOLD = 3.8;
export const HIGH_ENTROPY_MIN_LENGTH = 32;
/** Minimum number of digit<->non-digit transitions in a high-entropy candidate. */
export const HIGH_ENTROPY_MIN_SWITCHES = 2;

interface Span {
  start: number;
  end: number;
}

interface KnownRule {
  rule: string;
  re: RegExp;
  /** Optional extra check on the full match. */
  accept?: (m: RegExpExecArray) => boolean;
}

const TAIL = "(?![A-Za-z0-9_-])";

const KNOWN_RULES: KnownRule[] = [
  { rule: "private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { rule: "aws-access-key", re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { rule: "github-token", re: new RegExp(`(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}${TAIL}`, "g") },
  { rule: "github-token", re: new RegExp(`(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}${TAIL}`, "g") },
  { rule: "anthropic-key", re: new RegExp(`(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}${TAIL}`, "g") },
  {
    rule: "openai-key",
    re: new RegExp(`(?<![A-Za-z0-9_-])sk-(?!ant-)[A-Za-z0-9_-]{20,}${TAIL}`, "g"),
    // Avoid kebab-case words like "sk-learn-tutorial-for-beginners": a real key has digits.
    accept: (m) => /[0-9]/.test(m[0].slice(3)) && /[A-Za-z]/.test(m[0].slice(3)),
  },
  { rule: "slack-token", re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g },
  {
    rule: "jwt",
    re: new RegExp(`(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*${TAIL}`, "g"),
  },
  { rule: "npm-token", re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g },
  { rule: "google-api-key", re: new RegExp(`(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}${TAIL}`, "g") },
  { rule: "stripe-key", re: /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g },
  {
    rule: "url-credentials",
    // scheme://user:password@host — the password part (group 1) must not be a placeholder.
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@?#]+:([^\s\/@?#]+)@[^\s\/@]/gi,
    accept: (m) => !isPlaceholder(m[1] ?? ""),
  },
];

const KEYWORD_RE =
  /(?<![A-Za-z0-9])(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)((?:[_-][A-Za-z0-9]+)*)["'`]?\s*[:=]\s*["'`]?([\x21-\x7E]+)/gi;

const PLACEHOLDER_RES: RegExp[] = [
  /^<.*>$/,
  /^\[.*\]$/,
  /^\{.*\}$/,
  /^\*+$/,
  /^x+$/i,
  /^\.+$/,
  /^\$\{/, // ${VAR}, ${{ secrets.X }}
  /^\$[A-Za-z_][A-Za-z0-9_]*$/, // $VAR
  /^%[A-Za-z_][A-Za-z0-9_]*%$/, // %VAR%
  /^\{\{/,
  /^(?:process\.env|import\.meta\.env|env|secrets|vars)\./i,
  /^(?:true|false|null|none|undefined|required|optional|string)$/i,
  /^(?:your|my|the|some|example)[-_]/i,
  /(?:placeholder|example|changeme|redacted|dummy|sample)/i,
  /[-_]here$/i,
  /^[A-Z][A-Z0-9_]*$/, // an env var NAME (e.g. GITHUB_TOKEN), not its value
];

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_RES.some((re) => re.test(value));
}

function looksLikePathOrUrl(value: string): boolean {
  return (
    /^(?:~|\.{1,2})?\/[^\s]*$/.test(value) ||
    /^[A-Za-z]:\\/.test(value) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
  );
}

/** Mask a secret: keep at most 4 leading chars (fewer for short values), then "…". */
export function maskSecret(value: string): string {
  const keep = Math.max(1, Math.min(4, Math.floor(value.length / 4)));
  return Array.from(value).slice(0, keep).join("") + "…";
}

export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function overlaps(spans: Span[], s: Span): boolean {
  return spans.some((x) => s.start < x.end && x.start < s.end);
}

/** URLs (any scheme://...) up to whitespace or a closing bracket/quote. */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]+/gi;
const ENTROPY_TOKEN_RE = new RegExp(`[A-Za-z0-9+/=_-]{${HIGH_ENTROPY_MIN_LENGTH},}`, "g");

function digitLetterSwitches(s: string): number {
  let n = 0;
  for (let i = 1; i < s.length; i++) {
    if (/[0-9]/.test(s[i - 1] ?? "") !== /[0-9]/.test(s[i] ?? "")) n++;
  }
  return n;
}

function isEntropyCandidate(tok: string): boolean {
  // Pure hex (with optional dashes): git SHAs, MD5 / SHA-1 / SHA-256 digests, UUIDs.
  if (/^[0-9a-fA-F-]+$/.test(tok)) return false;
  // Slugs / paths / identifiers whose segments are plain words or plain numbers
  // (kebab-case-with-2026-12-07, src/memory/format, CamelCaseIdentifiers, FOO_BAR=--x).
  const segments = tok.split(/[-_/+=]+/).filter(Boolean);
  if (segments.every((seg) => /^[A-Za-z]+$/.test(seg) || /^[0-9]+$/.test(seg))) return false;
  // Must mix at least two of upper / lower / digit.
  const classes = [/[A-Z]/, /[a-z]/, /[0-9]/].filter((re) => re.test(tok)).length;
  if (classes < 2) return false;
  // Random tokens interleave digits and letters; identifiers like "Release2026" don't.
  if (digitLetterSwitches(tok) < HIGH_ENTROPY_MIN_SWITCHES) return false;
  return shannonEntropy(tok) >= HIGH_ENTROPY_THRESHOLD;
}

/** Detect likely secrets in free text. Returns one finding per suspicious span. */
export function detectSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const spans: Span[] = [];
  const add = (rule: string, span: Span, secret: string, label?: string) => {
    if (overlaps(spans, span)) return;
    spans.push(span);
    findings.push({ rule, excerpt: (label ? label + "=" : "") + maskSecret(secret) });
  };

  // 1. Known formats.
  for (const { rule, re, accept } of KNOWN_RULES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (accept && !accept(m)) continue;
      add(rule, { start: m.index, end: m.index + m[0].length }, m[0]);
    }
  }

  // 2. Keyword assignment.
  KEYWORD_RE.lastIndex = 0;
  let km: RegExpExecArray | null;
  while ((km = KEYWORD_RE.exec(text)) !== null) {
    const keyword = (km[1] ?? "") + (km[2] ?? "");
    // Strip trailing quote / punctuation that is not part of the value.
    const rawValue = km[3] ?? "";
    const value = rawValue.replace(/["'`,;.)\]}>]+$/, "");
    if (value.length < 6) continue;
    if (isPlaceholder(rawValue) || isPlaceholder(value) || looksLikePathOrUrl(value)) continue;
    // Token counts ("max token: 200000") are not secrets.
    if (/^token/i.test(km[1] ?? "") && /^\d+[kKmM]?$/.test(value)) continue;
    const valueStart = km.index + km[0].length - (km[3] ?? "").length;
    add("keyword-assignment", { start: valueStart, end: valueStart + value.length }, value, keyword);
  }

  // 3. High entropy — scan text with credential-free URLs blanked out.
  let scan = text;
  URL_RE.lastIndex = 0;
  scan = scan.replace(URL_RE, (u) => " ".repeat(u.length));
  ENTROPY_TOKEN_RE.lastIndex = 0;
  let em: RegExpExecArray | null;
  while ((em = ENTROPY_TOKEN_RE.exec(scan)) !== null) {
    const tok = em[0];
    if (isEntropyCandidate(tok)) {
      add("high-entropy", { start: em.index, end: em.index + tok.length }, tok);
    }
  }

  return findings;
}
