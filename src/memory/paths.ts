// Virtual file tree paths (PLAN section 3):
//   global/MEMORY.md, global/<name>.md
//   projects/<scope>/MEMORY.md, projects/<scope>/<name>.md

import { GLOBAL_SCOPE } from "./types";

export const INDEX_FILENAME = "MEMORY.md";
export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const NAME_MAX_LENGTH = 64;
const SCOPE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A valid memory name (kebab-case, <= 64 chars, not the reserved "memory"). */
export function isValidName(name: string): boolean {
  return name.length <= NAME_MAX_LENGTH && NAME_RE.test(name) && name !== "memory";
}

/** "global", or a lowercase repo-name-like scope (dots / underscores / dashes allowed, no ".."). */
export function isValidScope(scope: string): boolean {
  if (scope === GLOBAL_SCOPE) return true;
  return SCOPE_RE.test(scope) && !scope.includes("..");
}

/**
 * Turn a raw string (e.g. a git repo name) into a scope: lowercase, trim, strip a
 * trailing ".git", replace invalid chars with "-". Returns "" if nothing usable is
 * left; callers should check isValidScope. Note "global" stays "global".
 */
export function normalizeScope(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.replace(/\.git$/, "");
  s = s.replace(/[^a-z0-9._-]+/g, "-");
  s = s.replace(/\.{2,}/g, ".");
  s = s.replace(/-{2,}/g, "-");
  s = s.replace(/^[^a-z0-9]+/, "");
  s = s.slice(0, 64);
  s = s.replace(/[-._]+$/, "");
  return s;
}

function assertScope(scope: string): void {
  if (!isValidScope(scope)) throw new Error(`invalid scope: ${JSON.stringify(scope)}`);
}

/** "global" or "projects/<scope>". Throws on an invalid scope. */
export function scopeDir(scope: string): string {
  assertScope(scope);
  return scope === GLOBAL_SCOPE ? GLOBAL_SCOPE : `projects/${scope}`;
}

/** "<scopeDir>/<name>.md". Throws on an invalid scope or name. */
export function memoryPath(scope: string, name: string): string {
  if (!isValidName(name)) throw new Error(`invalid memory name: ${JSON.stringify(name)}`);
  return `${scopeDir(scope)}/${name}.md`;
}

/** "<scopeDir>/MEMORY.md". Throws on an invalid scope. */
export function indexPath(scope: string): string {
  return `${scopeDir(scope)}/${INDEX_FILENAME}`;
}

/**
 * Parse a virtual path (leading "/" optional). Returns null for anything that is not
 * exactly global/<file> or projects/<scope>/<file> with a valid scope and file.
 */
export function parsePath(
  path: string,
): { scope: string; name: string | null; isIndex: boolean } | null {
  const p = path.startsWith("/") ? path.slice(1) : path;
  const parts = p.split("/");
  let scope: string;
  let file: string;
  if (parts.length === 2 && parts[0] === GLOBAL_SCOPE) {
    scope = GLOBAL_SCOPE;
    file = parts[1] ?? "";
  } else if (parts.length === 3 && parts[0] === "projects") {
    scope = parts[1] ?? "";
    file = parts[2] ?? "";
    if (scope === GLOBAL_SCOPE || !isValidScope(scope)) return null;
  } else {
    return null;
  }
  if (file === INDEX_FILENAME) return { scope, name: null, isIndex: true };
  if (!file.endsWith(".md")) return null;
  const name = file.slice(0, -3);
  if (!isValidName(name)) return null;
  return { scope, name, isIndex: false };
}
