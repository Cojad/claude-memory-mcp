// Run: node --test plugin/cojad-cloud-memory/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeScope,
  repoNameFromUrl,
  originFromConfig,
  detectScope,
  detectEnvironment,
  buildContext,
  buildOutput,
} from "../scripts/session-start.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, "../scripts/session-start.mjs");

const hasGit = spawnSync("git", ["--version"]).status === 0;

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "cm-hook-"));
}

function gitInit(dir, origin) {
  execFileSync("git", ["init", "-q", dir]);
  if (origin) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
}

function runHook(stdin, env = {}) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CODE_REMOTE: "", CLAUDE_MEMORY_HOOK: "", ...env },
    timeout: 10000,
  });
  return { ...r, ms: Date.now() - t0 };
}

test("repoNameFromUrl: common remote URL forms", () => {
  const cases = {
    "https://github.com/Cojad/claude-memory-mcp": "claude-memory-mcp",
    "https://github.com/Cojad/claude-memory-mcp.git": "claude-memory-mcp",
    "https://github.com/Cojad/claude-memory-mcp/": "claude-memory-mcp",
    "https://user:pw@github.com/acme/Foo.git": "Foo",
    "http://local_proxy@127.0.0.1:12345/git/acme/bar": "bar",
    "git@github.com:acme/foo.git": "foo",
    "git@github.com:foo.git": "foo",
    "github.com:acme/foo.git": "foo",
    "ssh://git@github.com:22/acme/foo.git": "foo",
    "ssh://git@gitlab.example.com/group/sub/Proj.Name.git": "Proj.Name",
    "git://example.com/x/y.git": "y",
    "file:///srv/git/repo.git": "repo",
    "/srv/git/repo.git": "repo",
    "C:\\repos\\MyRepo": "MyRepo",
    "C:/repos/MyRepo.git": "MyRepo",
    "../sibling.git": "sibling",
    "https://dev.azure.com/org/proj/_git/Repo": "Repo",
  };
  for (const [url, want] of Object.entries(cases)) assert.equal(repoNameFromUrl(url), want, url);
  for (const bad of ["", "   ", null, undefined, "https://github.com/", "git@github.com:"]) {
    assert.equal(repoNameFromUrl(bad), "", String(bad));
  }
});

test("normalizeScope matches src/memory/paths.ts rule", () => {
  assert.equal(normalizeScope("Claude-Memory-MCP.git"), "claude-memory-mcp");
  assert.equal(normalizeScope("  My Repo!! "), "my-repo");
  assert.equal(normalizeScope("a..b"), "a.b");
  assert.equal(normalizeScope("--_x"), "x");
  assert.equal(normalizeScope("x-._"), "x");
  assert.equal(normalizeScope("專案"), "");
  assert.equal(normalizeScope("a".repeat(80)).length, 64);
});

test("originFromConfig reads [remote \"origin\"] url only", () => {
  const cfg = [
    "[core]",
    "\tbare = false",
    '[remote "upstream"]',
    "\turl = git@github.com:other/up.git",
    '[remote "origin"]',
    "\turl = https://github.com/acme/thing.git",
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
  ].join("\r\n");
  assert.equal(originFromConfig(cfg), "https://github.com/acme/thing.git");
  assert.equal(originFromConfig("[core]\n"), "");
});

test("detectEnvironment", () => {
  assert.equal(detectEnvironment({ CLAUDE_CODE_REMOTE: "true" }), "code-cloud");
  assert.equal(detectEnvironment({ CLAUDE_CODE_REMOTE: "TRUE" }), "code-cloud");
  assert.equal(detectEnvironment({ CLAUDE_CODE_REMOTE: "false" }), "code-cli");
  assert.equal(detectEnvironment({}), "code-cli");
});

test("detectScope: no git repo -> folder name; home / root -> none", () => {
  const base = tmp();
  try {
    const dir = path.join(base, "My Project");
    mkdirSync(dir);
    assert.equal(detectScope(dir, { home: base }), "my-project");
    assert.equal(detectScope(base, { home: base }), "");
    assert.equal(detectScope(path.parse(base).root, { home: base }), "");
    assert.equal(detectScope(path.join(base, "does-not-exist"), { home: base }), "");
    assert.equal(detectScope("", { home: base }), "");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("detectScope: git repo with origin -> repo name (also from a subdir)", { skip: !hasGit }, () => {
  const base = tmp();
  try {
    const repo = path.join(base, "local-checkout-name");
    gitInit(repo, "git@github.com:Acme/Real-Repo.git");
    const sub = path.join(repo, "src", "deep");
    mkdirSync(sub, { recursive: true });
    assert.equal(detectScope(repo, { home: base }), "real-repo");
    assert.equal(detectScope(sub, { home: base }), "real-repo");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("detectScope: git repo without origin -> top-level folder name", { skip: !hasGit }, () => {
  const base = tmp();
  try {
    const repo = path.join(base, "No_Remote.Repo");
    gitInit(repo);
    const sub = path.join(repo, "pkg");
    mkdirSync(sub);
    assert.equal(detectScope(sub, { home: base }), "no_remote.repo");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("detectScope: home dir that is itself a git repo still gets a scope", { skip: !hasGit }, () => {
  const base = tmp();
  try {
    gitInit(base, "https://github.com/me/dotfiles.git");
    assert.equal(detectScope(base, { home: base }), "dotfiles");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("buildContext / buildOutput shape and length", () => {
  const out = buildOutput("code-cloud", "claude-memory-mcp");
  assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /get_index/);
  assert.match(ctx, /remember/);
  assert.match(ctx, /environment="code-cloud", scope="claude-memory-mcp"/);
  assert.ok(ctx.length < 600, `context too long: ${ctx.length}`);

  const noScope = buildContext("code-cli", "");
  assert.doesNotMatch(noScope, /scope="/);
  assert.match(noScope, /environment="code-cli"/);
  assert.ok(noScope.length < 600);
});

test("hook end-to-end: stdin cwd -> JSON on stdout, fast, exit 0", { skip: !hasGit }, () => {
  const base = tmp();
  try {
    const repo = path.join(base, "checkout");
    gitInit(repo, "https://github.com/Cojad/claude-memory-mcp");
    const r = runHook(JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: repo }), {
      CLAUDE_CODE_REMOTE: "true",
    });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    const json = JSON.parse(r.stdout);
    assert.equal(json.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(json.hookSpecificOutput.additionalContext, /environment="code-cloud", scope="claude-memory-mcp"/);
    assert.ok(r.ms < 1000, `took ${r.ms}ms`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("hook end-to-end: invalid stdin falls back to process cwd, still exit 0", () => {
  const r = runHook("not json{");
  assert.equal(r.status, 0);
  const json = JSON.parse(r.stdout);
  assert.match(json.hookSpecificOutput.additionalContext, /environment="code-cli"/);
});

test("hook end-to-end: empty stdin works", () => {
  const r = runHook("");
  assert.equal(r.status, 0);
  assert.ok(JSON.parse(r.stdout).hookSpecificOutput);
});

test("hook end-to-end: non-string cwd is ignored; opt-out prints nothing", () => {
  const r = runHook(JSON.stringify({ cwd: 42 }));
  assert.equal(r.status, 0);
  assert.ok(JSON.parse(r.stdout).hookSpecificOutput);
  const off = runHook(JSON.stringify({ cwd: os.tmpdir() }), { CLAUDE_MEMORY_HOOK: "off" });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, "");
});

test("hook end-to-end: crash inside main is swallowed", () => {
  // Preload a module that breaks JSON.stringify so main() throws after detection.
  const dir = tmp();
  try {
    const preload = path.join(dir, "break.mjs");
    writeFileSync(preload, "JSON.stringify = () => { throw new Error('boom'); };\n");
    const r = spawnSync(process.execPath, ["--import", preload, SCRIPT], {
      input: JSON.stringify({ cwd: dir }),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hook end-to-end: without git on PATH, reads .git/config directly", { skip: !hasGit }, () => {
  const base = tmp();
  try {
    const repo = path.join(base, "checkout");
    gitInit(repo, "git@github.com:acme/From-Config.git");
    const sub = path.join(repo, "a", "b");
    mkdirSync(sub, { recursive: true });
    const emptyBin = path.join(base, "empty-bin");
    mkdirSync(emptyBin);
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ cwd: sub }),
      encoding: "utf8",
      env: { ...process.env, PATH: emptyBin, Path: emptyBin, CLAUDE_CODE_REMOTE: "" },
      timeout: 10000,
    });
    assert.equal(r.status, 0);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /scope="from-config"/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
