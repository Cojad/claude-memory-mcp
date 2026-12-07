#!/usr/bin/env node
// SessionStart hook for the cojad-cloud-memory plugin (Claude Memory).
//
// Reads the hook input (JSON on stdin), works out the memory scope for the session's cwd
// (git remote "origin" repo name -> git top-level folder name -> cwd folder name) and the
// environment (code-cloud / code-cli), then prints a short additionalContext telling Claude
// to call get_index of the Claude Memory MCP server first.
//
// Rules: never touches the network, never fails the session (any error -> exit 0 with no
// output), finishes fast (git calls have a short timeout). Works on Linux, macOS, Windows.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GIT_TIMEOUT_MS = 800;
const STDIN_TIMEOUT_MS = 1000;

/** Same rule as normalizeScope in src/memory/paths.ts (copied, not imported). */
export function normalizeScope(raw) {
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/\.git$/, "");
  s = s.replace(/[^a-z0-9._-]+/g, "-");
  s = s.replace(/\.{2,}/g, ".");
  s = s.replace(/-{2,}/g, "-");
  s = s.replace(/^[^a-z0-9]+/, "");
  s = s.slice(0, 64);
  s = s.replace(/[-._]+$/, "");
  return s;
}

const SCOPE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** normalizeScope + validity check; returns "" when the name can't be a scope. */
function toScope(raw) {
  if (!raw) return "";
  const s = normalizeScope(raw);
  return SCOPE_RE.test(s) && s !== "global" ? s : "";
}

/**
 * Repo name from a git remote URL: https://host/owner/repo(.git), ssh://git@host:22/owner/repo.git,
 * git@host:owner/repo.git, file paths (/srv/repo.git, C:\repos\repo). Returns "" if none.
 */
export function repoNameFromUrl(url) {
  if (typeof url !== "string") return "";
  let u = url.trim();
  if (!u) return "";
  u = u.replace(/[?#].*$/, ""); // query / fragment
  u = u.replace(/[\\/]+$/, ""); // trailing slashes
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    // scheme://[user@]host[:port]/path
    u = u.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  } else if (/^[^/\\@]+@[^/\\:]+:/.test(u) || /^[a-z0-9.-]{2,}:(?![\\/])/i.test(u)) {
    // scp-like: [user@]host:path  (but not a Windows drive like C:\ or C:/)
    u = u.replace(/^[^:]*:/, "");
  }
  const parts = u.split(/[\\/]+/).filter(Boolean);
  let last = parts.length ? parts[parts.length - 1] : "";
  last = last.replace(/\.git$/i, "");
  if (last === "" || last === "." || last === "..") return "";
  return last;
}

function git(cwd, args) {
  try {
    const out = execFileSync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return { ok: true, out: out.trim() };
  } catch (e) {
    // ENOENT = git not installed; anything else = not a repo / no such remote / timeout.
    return { ok: false, missing: e && e.code === "ENOENT" };
  }
}

/** Fallback when git isn't installed: find the enclosing repo and read origin from its config. */
function findRepoManually(cwd) {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 100; i++) {
    const dotGit = path.join(dir, ".git");
    if (existsSync(dotGit)) {
      let gitDir = dotGit;
      try {
        if (statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
          if (m) gitDir = path.resolve(dir, m[1].trim());
        }
        // Linked worktrees keep the shared config in the "commondir".
        const commonFile = path.join(gitDir, "commondir");
        if (existsSync(commonFile)) gitDir = path.resolve(gitDir, readFileSync(commonFile, "utf8").trim());
      } catch {
        /* ignore */
      }
      let originUrl = "";
      try {
        originUrl = originFromConfig(readFileSync(path.join(gitDir, "config"), "utf8"));
      } catch {
        /* ignore */
      }
      return { topLevel: dir, originUrl };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** url of [remote "origin"] in a git config file's text. */
export function originFromConfig(text) {
  let inOrigin = false;
  for (const line of String(text).split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
      continue;
    }
    if (inOrigin) {
      const m = /^\s*url\s*=\s*(.+?)\s*$/i.exec(line);
      if (m) return m[1].replace(/^"(.*)"$/, "$1");
    }
  }
  return "";
}

function samePath(a, b) {
  const norm = (p) => {
    let r = path.resolve(p).replace(/[\\/]+$/, "");
    if (process.platform === "win32" || process.platform === "darwin") r = r.toLowerCase();
    return r;
  };
  return norm(a) === norm(b);
}

/**
 * Scope for a working directory: origin repo name -> git top-level folder -> cwd folder.
 * Outside a git repo, the home directory and filesystem roots have no scope ("").
 */
export function detectScope(cwd, { home = os.homedir() } = {}) {
  if (!cwd) return "";
  const dir = path.resolve(cwd);
  if (!existsSync(dir)) return "";

  let topLevel = "";
  let originUrl = "";
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.ok && top.out) {
    topLevel = top.out;
    const origin = git(dir, ["remote", "get-url", "origin"]);
    if (origin.ok) originUrl = origin.out;
  } else if (top.missing) {
    const repo = findRepoManually(dir);
    if (repo) ({ topLevel, originUrl } = repo);
  }

  if (topLevel) {
    return toScope(repoNameFromUrl(originUrl)) || toScope(path.basename(topLevel));
  }
  if (home && samePath(dir, home)) return "";
  if (path.dirname(dir) === dir) return ""; // filesystem / drive root
  return toScope(path.basename(dir));
}

/** "code-cloud" in a Claude Code cloud session (CLAUDE_CODE_REMOTE=true), else "code-cli". */
export function detectEnvironment(env = process.env) {
  return String(env.CLAUDE_CODE_REMOTE || "").toLowerCase() === "true" ? "code-cloud" : "code-cli";
}

export function buildContext(environment, scope) {
  const args = scope
    ? `environment="${environment}", scope="${scope}"`
    : `environment="${environment}" (不在專案中, 不帶 scope)`;
  const saveScope = scope ? `scope="${scope}"` : `適當的 scope`;
  return [
    `[Claude Memory] 本 session: environment=${environment}, scope=${scope || "(無)"}。`,
    `開始工作前, 先呼叫 Claude Memory MCP server (claude.ai connector「Claude Memory」或本機的 claude-memory) 的 get_index 工具, 參數 ${args}, 並照它回傳的記憶模式指引做; 需要時用 recall 讀相關記憶。`,
    `使用者糾正你、說出偏好或工作習慣、確認不明顯的做法、或說「記住」時, 依 remember 的規則存 (專案相關用 ${saveScope}, 跨專案的偏好用 "global")。`,
    `找不到這個 MCP server 就略過此提示。`,
  ].join("\n");
}

export function buildOutput(environment, scope) {
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: buildContext(environment, scope),
    },
  };
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    const done = () => resolve(data);
    const timer = setTimeout(done, STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      done();
    });
  });
}

export async function main() {
  try {
    if (/^(0|off|false|no)$/i.test(process.env.CLAUDE_MEMORY_HOOK || "")) return;
    const raw = await readStdin();
    let input = {};
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      input = {};
    }
    const cwd =
      (input && typeof input.cwd === "string" && input.cwd) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const scope = detectScope(cwd);
    const environment = detectEnvironment();
    process.stdout.write(JSON.stringify(buildOutput(environment, scope)) + "\n");
  } catch {
    // Never break the session: no output, exit 0.
  }
}

const isMain = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  main().finally(() => process.exit(0));
}
