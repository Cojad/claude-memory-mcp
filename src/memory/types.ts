// Shared contracts between the memory file format library (format.ts, secrets.ts)
// and the storage / MCP layer. See doc/PLAN.md sections 3 and 4.

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const SOURCES = ["chat", "code-cloud", "code-cli"] as const;
export type Source = (typeof SOURCES)[number];

/** A memory as structured data. Serialized to a native Claude Code memory .md file. */
export interface Memory {
  /** kebab-case slug; equals the filename without `.md`. */
  name: string;
  /** One line, used in MEMORY.md and for relevance. */
  description: string;
  type: MemoryType;
  /** Main content (markdown), without the Why / How to apply / related lines. */
  body: string;
  /** Required for feedback / project. */
  why?: string;
  /** Required for feedback / project. */
  howToApply?: string;
  /** Names of related memories, rendered as [[name]]. */
  related: string[];
  /** ISO 8601, written by the server into frontmatter `modified`. */
  modified?: string;
}

export interface ValidationError {
  /** e.g. "frontmatter", "name", "description", "type", "why", "how_to_apply", "secret", "path" */
  field: string;
  message: string;
}

export type ParseResult =
  | { ok: true; memory: Memory }
  | { ok: false; errors: ValidationError[] };

export interface SecretFinding {
  /** Rule id, e.g. "aws-access-key", "github-token", "private-key", "keyword-assignment", "high-entropy". */
  rule: string;
  /** Short masked excerpt, never the full secret. */
  excerpt: string;
}

/** Entry used to build MEMORY.md. */
export interface IndexEntry {
  name: string;
  description: string;
  type: MemoryType;
  /** ISO 8601 */
  updatedAt: string;
}

export interface IndexLimits {
  maxLines: number; // 200
  maxBytes: number; // 25 * 1024
  maxLineChars: number; // 150
}

export const DEFAULT_INDEX_LIMITS: IndexLimits = {
  maxLines: 200,
  maxBytes: 25 * 1024,
  maxLineChars: 150,
};

/**
 * Virtual file tree paths (PLAN section 3):
 *   global/MEMORY.md, global/<name>.md
 *   projects/<scope>/MEMORY.md, projects/<scope>/<name>.md
 * scope "global" maps to the global/ folder.
 */
export const GLOBAL_SCOPE = "global";
